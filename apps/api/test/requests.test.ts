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
  actor_kind: string;
  actor_id: string | null;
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
      SELECT id::text AS id, action, actor_login, actor_kind, actor_id::text AS actor_id, object_type, object_id::text AS object_id, details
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
  it("archives a failed request and keeps it available in the archive", async () => {
    const request = await db
      .insertInto("request")
      .values({
        author_id: String(people.user1),
        beneficiary_id: String(people.user2),
        justification: "Archive test",
        status: "failed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("request_item")
      .values({
        request_id: request.id,
        entitlement_id: String(stdEntId),
        status: "failed",
      })
      .execute();
    const id = Number(request.id);
    expect(
      (await call("POST", `/api/requests/${id}/archive`, "owner", { comment: "Finished" })).status,
    ).toBe(403);
    expect(
      (await call("POST", `/api/requests/${id}/archive`, "user1", { comment: "  " })).status,
    ).toBe(422);
    const beforeNotifications = await db.selectFrom("notification").select("id").execute();
    const beforeOutbox = await db.selectFrom("outbox_task").select("id").execute();
    const jobsBefore = await sql<{
      count: string;
    }>`SELECT count(*)::text AS count FROM pgboss.job`.execute(testDb.ownerDb);
    const result = await call("POST", `/api/requests/${id}/archive`, "user1", {
      comment: "Finished",
    });
    expect(result.status).toBe(200);
    expect(requestDetailSchema.parse(result.body).canArchive).toBe(false);
    const audits = (await auditRows("request", id)).filter(
      (row) => row.action === "request.archived",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_kind: "user",
      actor_id: String(people.user1),
      actor_login: "api.user1",
    });
    expect(audits[0]?.details).toMatchObject({ comment: "Finished" });
    expect(await db.selectFrom("notification").select("id").execute()).toEqual(beforeNotifications);
    expect(await db.selectFrom("outbox_task").select("id").execute()).toEqual(beforeOutbox);
    expect(
      await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job`.execute(
        testDb.ownerDb,
      ),
    ).toEqual(jobsBefore);
    expect(
      (await call("POST", `/api/requests/${id}/archive`, "user1", { comment: "Again" })).status,
    ).toBe(409);
    expect((await call("GET", `/api/requests/${id}`, "user2")).status).toBe(200);
    const active = await call("GET", "/api/requests?scope=mine", "user1");
    expect(requestsListResponseSchema.parse(active.body).items.some((item) => item.id === id)).toBe(
      false,
    );
    const archived = await call("GET", "/api/requests?scope=mine&archive=archived", "user1");
    expect(
      requestsListResponseSchema.parse(archived.body).items.some((item) => item.id === id),
    ).toBe(true);
  });

  it.each([
    ["NUL", "Done\u0000later"],
    ["unpaired high surrogate", "Done\ud800"],
    ["unpaired low surrogate", "Done\udc00"],
    ["reversed surrogate pair", "Done\udc00\ud800"],
  ])("rejects %s in an archive comment without writing", async (_label, comment) => {
    const request = await db
      .insertInto("request")
      .values({
        author_id: String(people.user1),
        beneficiary_id: String(people.user2),
        justification: "Archive validation",
        status: "failed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("request_item")
      .values({ request_id: request.id, entitlement_id: String(stdEntId), status: "failed" })
      .execute();
    const result = await call("POST", `/api/requests/${request.id}/archive`, "user1", {
      comment,
    });
    expect(result.status).toBe(422);
    expect(errorEnvelopeSchema.parse(result.body).details?.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "comment" })]),
    );
    expect(
      (
        await db
          .selectFrom("request")
          .select("archived_at")
          .where("id", "=", request.id)
          .executeTakeFirstOrThrow()
      ).archived_at,
    ).toBeNull();
    expect(await auditRows("request", Number(request.id))).toHaveLength(0);
  });

  it("preserves a non-BMP archive comment in the audit", async () => {
    const request = await db
      .insertInto("request")
      .values({
        author_id: String(people.user1),
        beneficiary_id: String(people.user2),
        justification: "Archive validation",
        status: "failed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("request_item")
      .values({ request_id: request.id, entitlement_id: String(stdEntId), status: "failed" })
      .execute();
    const comment = "Done \ud83d\ude80";
    const result = await call("POST", `/api/requests/${request.id}/archive`, "user1", { comment });
    expect(result.status).toBe(200);
    const audits = (await auditRows("request", Number(request.id))).filter(
      (row) => row.action === "request.archived",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ comment });
  });

  it("only archives final failed requests, serializing concurrent attempts", async () => {
    const makeRequest = async (statuses: string[]) => {
      const request = await db
        .insertInto("request")
        .values({
          author_id: String(people.user1),
          beneficiary_id: String(people.user2),
          justification: "Archive cases",
          status: "failed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      for (const [index, status] of statuses.entries()) {
        await db
          .insertInto("request_item")
          .values({
            request_id: request.id,
            entitlement_id: String([stdEntId, fixedEntId, privEntId, retiredEntId][index]),
            status,
            ...(status === "cancelled" ? { cancel_reason: "author_cancelled" } : {}),
          })
          .execute();
      }
      return Number(request.id);
    };
    for (const statuses of [
      [],
      ["pending"],
      ["approved"],
      ["failed", "pending"],
      ["failed", "approved"],
      ["provisioned", "pending"],
    ]) {
      const id = await makeRequest(statuses);
      expect(
        (await call("POST", `/api/requests/${id}/archive`, "admin", { comment: "Done" })).status,
      ).toBe(409);
    }
    for (const actor of ["user2", "admin"]) {
      const id = await makeRequest(["failed", "provisioned", "cancelled", "rejected"]);
      expect(
        (await call("POST", `/api/requests/${id}/archive`, actor, { comment: "Done" })).status,
      ).toBe(200);
    }
    const id = await makeRequest(["failed"]);
    const outcomes = await Promise.all([
      call("POST", `/api/requests/${id}/archive`, "user1", { comment: "First" }),
      call("POST", `/api/requests/${id}/archive`, "user2", { comment: "Second" }),
    ]);
    expect(outcomes.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(
      (await auditRows("request", id)).filter((row) => row.action === "request.archived"),
    ).toHaveLength(1);
  });

  it("archives completed, rejected, cancelled, and onboarding requests with optional comment rules", async () => {
    const makeAccessRequest = async (
      status: "completed" | "rejected" | "cancelled" | "failed",
      itemStatuses: string[],
    ) => {
      const request = await db
        .insertInto("request")
        .values({
          author_id: String(people.user1),
          beneficiary_id: String(people.user2),
          justification: `Archive ${status}`,
          status,
          closed_at: status === "failed" ? null : clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      for (const [index, itemStatus] of itemStatuses.entries()) {
        await db
          .insertInto("request_item")
          .values({
            request_id: request.id,
            entitlement_id: String([stdEntId, fixedEntId, privEntId, retiredEntId][index]),
            status: itemStatus,
            ...(itemStatus === "cancelled" ? { cancel_reason: "author_cancelled" } : {}),
          })
          .execute();
      }
      return Number(request.id);
    };

    const completedId = await makeAccessRequest("completed", ["provisioned"]);
    const completedDetail = requestDetailSchema.parse(
      (await call("GET", `/api/requests/${completedId}`, "user1")).body,
    );
    expect(completedDetail.canArchive).toBe(true);
    expect(
      requestDetailSchema.parse((await call("GET", `/api/requests/${completedId}`, "owner")).body)
        .canArchive,
    ).toBe(false);
    expect((await call("POST", `/api/requests/${completedId}/archive`, "owner", {})).status).toBe(
      403,
    );
    expect(
      (
        await call("POST", `/api/requests/${completedId}/archive`, "user1", {
          comment: "Bad\u0000text",
        })
      ).status,
    ).toBe(422);
    const completedArchived = await call(
      "POST",
      `/api/requests/${completedId}/archive`,
      "user1",
      {},
    );
    expect(completedArchived.status).toBe(200);
    const parsedCompleted = requestDetailSchema.parse(completedArchived.body);
    expect(parsedCompleted.archivedAt).toBeDefined();
    expect(parsedCompleted.canArchive).toBe(false);
    const completedAudits = (await auditRows("request", completedId)).filter(
      (row) => row.action === "request.archived",
    );
    expect(completedAudits).toHaveLength(1);
    expect(completedAudits[0]?.details).not.toHaveProperty("comment");
    expect((await call("POST", `/api/requests/${completedId}/archive`, "user1", {})).status).toBe(
      409,
    );

    const rejectedId = await makeAccessRequest("rejected", ["rejected"]);
    const rejectedArchived = await call("POST", `/api/requests/${rejectedId}/archive`, "user2", {
      comment: "",
    });
    expect(rejectedArchived.status).toBe(200);
    const rejectedAudits = (await auditRows("request", rejectedId)).filter(
      (row) => row.action === "request.archived",
    );
    expect(rejectedAudits).toHaveLength(1);
    expect(rejectedAudits[0]?.details).not.toHaveProperty("comment");

    const cancelledId = await makeAccessRequest("cancelled", ["cancelled"]);
    const cancelledArchived = await call("POST", `/api/requests/${cancelledId}/archive`, "admin", {
      comment: "  Cleaned up  ",
    });
    expect(cancelledArchived.status).toBe(200);
    const cancelledAudits = (await auditRows("request", cancelledId)).filter(
      (row) => row.action === "request.archived",
    );
    expect(cancelledAudits).toHaveLength(1);
    expect(cancelledAudits[0]?.details).toMatchObject({ comment: "Cleaned up" });

    const failedId = await makeAccessRequest("failed", ["failed"]);
    for (const body of [{}, { comment: "" }, { comment: "   " }]) {
      const res = await call("POST", `/api/requests/${failedId}/archive`, "user1", body);
      expect(res.status).toBe(422);
      expect(errorEnvelopeSchema.parse(res.body).details?.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: "comment" })]),
      );
    }

    const kcSystem = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();

    const makeOnboarding = async (
      login: string,
      status: "completed" | "rejected" | "failed" | "in_progress",
      itemStatus: "provisioned" | "rejected",
      accountTaskStatus?: "done" | "failed",
    ) => {
      const person = await db
        .insertInto("person")
        .values({
          login,
          full_name: `Onboarding ${login}`,
          email: `${login}@example.com`,
          status: accountTaskStatus === "done" ? "active" : "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const request = await db
        .insertInto("request")
        .values({
          author_id: String(people.admin),
          beneficiary_id: person.id,
          kind: "onboarding",
          justification: `Onboarding ${login}`,
          status,
          closed_at: status === "completed" || status === "rejected" ? clock.now() : null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: String(stdEntId),
          status: itemStatus,
        })
        .execute();
      if (accountTaskStatus !== undefined) {
        await db
          .insertInto("outbox_task")
          .values({
            operation: "ensure_account",
            person_id: person.id,
            system_id: kcSystem.id,
            idempotency_key: `ensure_account:${person.id}:${kcSystem.id}:${login}`,
            status: accountTaskStatus,
            payload: { onboardingRequestId: Number(request.id) },
            ...(accountTaskStatus === "failed"
              ? { last_error: "system_unavailable" }
              : { finished_at: clock.now() }),
          })
          .execute();
      }
      return Number(request.id);
    };

    const failedAccountOnboardingId = await makeOnboarding(
      "onb.failed.acc",
      "failed",
      "provisioned",
      "failed",
    );
    expect(
      requestDetailSchema.parse(
        (await call("GET", `/api/requests/${failedAccountOnboardingId}`, "admin")).body,
      ).canArchive,
    ).toBe(true);
    expect(
      (await call("POST", `/api/requests/${failedAccountOnboardingId}/archive`, "admin", {}))
        .status,
    ).toBe(422);
    expect(
      (
        await call("POST", `/api/requests/${failedAccountOnboardingId}/archive`, "admin", {
          comment: "Account step failed",
        })
      ).status,
    ).toBe(200);

    const doneOnboardingId = await makeOnboarding(
      "onb.done.acc",
      "completed",
      "provisioned",
      "done",
    );
    expect(
      requestDetailSchema.parse(
        (await call("GET", `/api/requests/${doneOnboardingId}`, "admin")).body,
      ).canArchive,
    ).toBe(true);
    expect(
      (await call("POST", `/api/requests/${doneOnboardingId}/archive`, "admin", {})).status,
    ).toBe(200);

    const rejectedOnboardingId = await makeOnboarding("onb.rej.acc", "rejected", "rejected");
    expect(
      requestDetailSchema.parse(
        (await call("GET", `/api/requests/${rejectedOnboardingId}`, "admin")).body,
      ).canArchive,
    ).toBe(true);
    expect(
      (await call("POST", `/api/requests/${rejectedOnboardingId}/archive`, "admin", {})).status,
    ).toBe(200);

    const awaitingAccountOnboardingId = await makeOnboarding(
      "onb.wait.acc",
      "in_progress",
      "provisioned",
    );
    expect(
      requestDetailSchema.parse(
        (await call("GET", `/api/requests/${awaitingAccountOnboardingId}`, "admin")).body,
      ).canArchive,
    ).toBe(false);
    expect(
      (await call("POST", `/api/requests/${awaitingAccountOnboardingId}/archive`, "admin", {}))
        .status,
    ).toBe(409);
  });

  it("returns archived requests to working lists on grant retry and serializes a concurrent archive", async () => {
    const makeFailedGrant = async (beneficiary: number | undefined) => {
      if (beneficiary === undefined) throw new Error("Missing beneficiary");
      const request = await db
        .insertInto("request")
        .values({
          author_id: String(people.user1),
          beneficiary_id: String(beneficiary),
          justification: "Retry archive",
          status: "failed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await db
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: String(othersEntId),
          status: "failed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await db
        .insertInto("access_grant")
        .values({
          request_item_id: item.id,
          person_id: String(beneficiary),
          entitlement_id: String(othersEntId),
          status: "failed",
          origin: "request",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { id: Number(request.id), grantId: Number(grant.id) };
    };
    const first = await makeFailedGrant(people.user2);
    expect(
      (await call("POST", `/api/requests/${first.id}/archive`, "user1", { comment: "Done" }))
        .status,
    ).toBe(200);
    expect((await call("POST", `/api/grants/${first.grantId}/retry`, "admin", {})).status).toBe(
      202,
    );
    expect(
      (
        await db
          .selectFrom("request")
          .select("archived_at")
          .where("id", "=", String(first.id))
          .executeTakeFirstOrThrow()
      ).archived_at,
    ).toBeNull();

    const second = await makeFailedGrant(people.user3);
    const [archive, retry] = await Promise.all([
      call("POST", `/api/requests/${second.id}/archive`, "user1", { comment: "Done" }),
      call("POST", `/api/grants/${second.grantId}/retry`, "admin", {}),
    ]);
    expect([200, 409]).toContain(archive.status);
    expect(retry.status).toBe(202);
    expect(
      (
        await db
          .selectFrom("request")
          .select("archived_at")
          .where("id", "=", String(second.id))
          .executeTakeFirstOrThrow()
      ).archived_at,
    ).toBeNull();
  });

  it("returns archived onboarding to work on account retry and rejects archive while it is queued", async () => {
    const request = await db
      .insertInto("request")
      .values({
        author_id: String(people.admin),
        beneficiary_id: String(people.pending),
        kind: "onboarding",
        justification: "Account retry",
        status: "failed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("request_item")
      .values({
        request_id: request.id,
        entitlement_id: String(stdEntId),
        status: "failed",
      })
      .execute();
    const id = Number(request.id);
    expect(
      (await call("POST", `/api/requests/${id}/archive`, "admin", { comment: "Done" })).status,
    ).toBe(200);
    expect((await call("POST", `/api/onboarding/${id}/retry-account`, "admin", {})).status).toBe(
      202,
    );
    expect(
      (
        await db
          .selectFrom("request")
          .select("archived_at")
          .where("id", "=", request.id)
          .executeTakeFirstOrThrow()
      ).archived_at,
    ).toBeNull();
    expect(
      (await call("POST", `/api/requests/${id}/archive`, "admin", { comment: "Again" })).status,
    ).toBe(409);
  });

  it("filters archived requests before pagination and enforces list visibility", async () => {
    const settings = await call("GET", "/api/admin/settings", "admin");
    expect(
      (
        await call("PUT", "/api/admin/settings", "admin", {
          revision: (settings.body as { revision: number }).revision,
          settings: { requestVisibility: "participants" },
        })
      ).status,
    ).toBe(200);
    const person = await db
      .insertInto("person")
      .values({
        login: "archive.pages",
        full_name: "Archive Pages",
        email: "archive.pages@example.com",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const ids: number[] = [];
    for (const archived of [true, false, true, true]) {
      const request = await db
        .insertInto("request")
        .values({
          author_id: person.id,
          beneficiary_id: person.id,
          status: "failed",
          justification: "Archive pages",
          archived_at: archived ? clock.now() : null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("request_item")
        .values({ request_id: request.id, entitlement_id: String(stdEntId), status: "failed" })
        .execute();
      if (archived) ids.unshift(Number(request.id));
    }
    let cursor: string | null = null;
    const seen: number[] = [];
    do {
      const res = await call(
        "GET",
        `/api/requests?scope=all&archive=archived&person=${person.id}&entitlement=${stdEntId}&status=failed&kind=access&q=archive.pages&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        "admin",
      );
      expect(res.status).toBe(200);
      const page = requestsListResponseSchema.parse(res.body);
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids);
    expect(
      (await call("GET", `/api/requests?scope=all&archive=archived&person=${person.id}`, "user3"))
        .status,
    ).toBe(403);
    const mine = requestsListResponseSchema.parse(
      (await call("GET", "/api/requests?scope=mine&archive=archived", "user3")).body,
    );
    expect(mine.items.some((item) => ids.includes(item.id))).toBe(false);
  });
});
