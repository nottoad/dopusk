import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type {
  ApplicationDetail,
  ApplicationSummary,
  CreateApplicationBody,
} from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { Actor } from "../../src/actor";
import {
  assignEntitlementsApplication,
  createApplication,
  deleteApplication,
  getApplication,
  listApplications,
  listCatalogApplications,
  matchImportApplication,
  resolveImportApplication,
  updateApplication,
} from "../../src/applications";
import { AUDIT_OBJECT_TYPE } from "../../src/audit";
import { type HeldTransaction, holdTransaction, openNamedDb, waitForLockWait } from "../locks";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MISSING_APPLICATION_ID = "0b0e0000-0000-4000-8000-000000000001";
const START = "2026-08-01T10:00:00.000Z";
const MINUTE = 60_000;

interface AuditRow {
  action: string;
  object_type: string;
  object_id: number | null;
  actor_login: string;
  details: Record<string, unknown>;
}

describe("application directory", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let admin: Actor;
  let user: Actor;
  let options: { clock: ManualClock };
  const clock = new ManualClock(START);
  let billingView: number;
  let billingEdit: number;
  let grafanaView: number;
  let portalUser: number;
  let billing: string;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    options = { clock };
    const system = await db
      .insertInto("target_system")
      .values({
        code: "applications-core",
        name: "Applications core",
        connector_type: "keycloak",
        mark: 1,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const seedActor = async (login: string, role: "admin" | "user"): Promise<Actor> => {
      const person = await db
        .insertInto("person")
        .values({
          login,
          full_name: login,
          email: `${login}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return {
        kind: "user",
        userId: `apps81-${login}`,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    };
    admin = await seedActor("apps81.admin", "admin");
    user = await seedActor("apps81.user", "user");
    const entitlement = async (code: string) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: system.id,
              code,
              name: code,
              external_ref: { object: `/${code}` },
              approval_class: "standard",
              is_requestable: false,
              reconcile_mode: "off",
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    billingView = await entitlement("billing-view");
    billingEdit = await entitlement("billing-edit");
    grafanaView = await entitlement("grafana-view");
    portalUser = await entitlement("portal-user");
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function applicationEvents(): Promise<AuditRow[]> {
    const { rows } = await sql<AuditRow>`
      SELECT action, object_type, object_id::int AS object_id, actor_login, details
      FROM audit_event
      WHERE action LIKE 'application.%'
      ORDER BY id
    `.execute(db);
    return rows;
  }

  async function entitlementState(
    id: number,
  ): Promise<{ application_id: string | null; revision: number } | null> {
    const { rows } = await sql<{ application_id: string | null; revision: number }>`
      SELECT application_id, revision FROM entitlement WHERE id = ${id}::bigint
    `.execute(db);
    return rows[0] ?? null;
  }

  function slugs(page: { items: ApplicationDetail[] }): string[] {
    return page.items.map((application) => application.slug);
  }

  // The directory reports a change of an application on its own object; a link change
  // belongs to the access item.
  function event(
    kind: "assigned" | "created" | "deleted" | "unassigned" | "updated",
    details: Record<string, unknown>,
    objectId: number | null = null,
  ): AuditRow {
    const own = kind === "created" || kind === "updated" || kind === "deleted";
    return {
      action: `application.${kind}`,
      object_type: own ? AUDIT_OBJECT_TYPE.APPLICATION : AUDIT_OBJECT_TYPE.ENTITLEMENT,
      object_id: own ? null : objectId,
      actor_login: admin.login,
      details,
    };
  }

  function createdEvent(id: string, stored: Record<string, unknown>): AuditRow {
    return event("created", { applicationId: id, before: null, after: stored });
  }

  // One action covers both directions of a link change; the details name the direction.
  function linkEvent(
    direction: "assigned" | "unassigned",
    details: Record<string, unknown>,
    objectId: number | null = null,
  ): AuditRow {
    return event("assigned", { applicationAction: direction, ...details }, objectId);
  }

  it("creates an application through the app role and records one audit event", async () => {
    const created = await createApplication(
      db,
      admin,
      {
        slug: "billing",
        name: "  Billing  ",
        mark: "receipt",
        description: "Invoices and payments",
      },
      options,
    );
    expect(created).toEqual({
      id: expect.stringMatching(UUID_RE),
      slug: "billing",
      name: "Billing",
      mark: "receipt",
      description: "Invoices and payments",
      entitlementsCount: 0,
      createdAt: START,
      updatedAt: START,
    });
    billing = created.id;
    expect(await getApplication(db, admin, billing)).toEqual(created);
    expect(await applicationEvents()).toEqual([
      createdEvent(billing, {
        slug: "billing",
        name: "Billing",
        mark: "receipt",
        description: "Invoices and payments",
      }),
    ]);
  }, 30_000);

  it("stores an omitted mark and description as absent", async () => {
    const grafana = await createApplication(
      db,
      admin,
      { slug: "grafana", name: "Grafana" },
      options,
    );
    expect(grafana).toEqual({
      id: expect.stringMatching(UUID_RE),
      slug: "grafana",
      name: "Grafana",
      mark: null,
      entitlementsCount: 0,
      createdAt: START,
      updatedAt: START,
    });
    expect("description" in grafana).toBe(false);
    expect(await getApplication(db, admin, grafana.id)).toEqual(grafana);
  }, 30_000);

  it("rejects a taken slug without a second row or event", async () => {
    const events = (await applicationEvents()).length;
    await expect(
      createApplication(db, admin, { slug: "billing", name: "Duplicate" }, options),
    ).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "slug", message: "application_slug_taken" }] },
    });
    expect(slugs(await listApplications(db, admin, {}))).toEqual(["billing", "grafana"]);
    expect(await applicationEvents()).toHaveLength(events);
  }, 30_000);

  it("rejects invalid fields with a coded issue and writes nothing", async () => {
    const events = (await applicationEvents()).length;
    const cases: [string, CreateApplicationBody, string, string][] = [
      ["uppercase slug", { slug: "Billing", name: "Billing" }, "slug", "invalid_application_slug"],
      ["leading hyphen", { slug: "-billing", name: "Billing" }, "slug", "invalid_application_slug"],
      [
        "trailing hyphen",
        { slug: "billing-", name: "Billing" },
        "slug",
        "invalid_application_slug",
      ],
      [
        "underscore",
        { slug: "billing_platform", name: "Billing" },
        "slug",
        "invalid_application_slug",
      ],
      ["long slug", { slug: "a".repeat(65), name: "Billing" }, "slug", "invalid_application_slug"],
      ["empty slug", { slug: "", name: "Billing" }, "slug", "invalid_application_slug"],
      ["blank name", { slug: "blank-name", name: " \t " }, "name", "invalid_application_name"],
      [
        "long name",
        { slug: "long-name", name: "a".repeat(121) },
        "name",
        "invalid_application_name",
      ],
      [
        "control character in name",
        { slug: "ctl-name", name: "Billing\u0000" },
        "name",
        "invalid_application_name",
      ],
      [
        "line break in name",
        { slug: "br-name", name: "Bill\ning" },
        "name",
        "invalid_application_name",
      ],
      [
        "uppercase mark",
        { slug: "upper-mark", name: "Billing", mark: "Receipt" },
        "mark",
        "invalid_application_mark",
      ],
      [
        "markup in mark",
        { slug: "svg-mark", name: "Billing", mark: "<svg onload=alert(1)>" },
        "mark",
        "invalid_application_mark",
      ],
      [
        "address in mark",
        { slug: "url-mark", name: "Billing", mark: "https://example.com/i.png" },
        "mark",
        "invalid_application_mark",
      ],
      [
        "long mark",
        { slug: "long-mark", name: "Billing", mark: "a".repeat(33) },
        "mark",
        "invalid_application_mark",
      ],
      [
        "long description",
        { slug: "long-text", name: "Billing", description: "a".repeat(1001) },
        "description",
        "invalid_application_description",
      ],
      [
        "control character in description",
        { slug: "ctl-text", name: "Billing", description: "line\u0001" },
        "description",
        "invalid_application_description",
      ],
    ];
    for (const [label, body, path, message] of cases) {
      const outcome = await createApplication(db, admin, body, options).then(
        () => "created",
        (error: unknown) => error,
      );
      expect([label, outcome]).toEqual([
        label,
        expect.objectContaining({ code: "validation", details: { issues: [{ path, message }] } }),
      ]);
    }
    // A description may hold tabs and line feeds, a mark may hold digits and hyphens.
    const valid = await createApplication(
      db,
      admin,
      {
        slug: "payments-2",
        name: "P".repeat(120),
        mark: "receipt-2",
        description: "First\ttab\nSecond line",
      },
      options,
    );
    expect(valid).toMatchObject({
      slug: "payments-2",
      mark: "receipt-2",
      description: "First\ttab\nSecond line",
    });
    expect(slugs(await listApplications(db, admin, {}))).toEqual([
      "billing",
      "grafana",
      "payments-2",
    ]);
    expect(await applicationEvents()).toHaveLength(events + 1);
  }, 30_000);

  it("refuses every operation without an administrator", async () => {
    const events = (await applicationEvents()).length;
    const states = await Promise.all([entitlementState(billingView), entitlementState(portalUser)]);
    for (const [caller, code, reason] of [
      [user, "forbidden", "admin_required"],
      [null, "unauthenticated", undefined],
    ] as const) {
      const refusal = { code, ...(reason ? { details: { reason } } : {}) };
      await expect(
        createApplication(db, caller, { slug: "forbidden", name: "Forbidden" }, options),
      ).rejects.toMatchObject(refusal);
      await expect(
        updateApplication(db, caller, billing, { name: "Forbidden" }, options),
      ).rejects.toMatchObject(refusal);
      await expect(deleteApplication(db, caller, billing, options)).rejects.toMatchObject(refusal);
      await expect(listApplications(db, caller, {})).rejects.toMatchObject(refusal);
      await expect(getApplication(db, caller, billing)).rejects.toMatchObject(refusal);
      await expect(
        assignEntitlementsApplication(
          db,
          caller,
          { entitlementIds: [billingView], applicationId: billing },
          options,
        ),
      ).rejects.toMatchObject(refusal);
      await expect(
        matchImportApplication(db, caller, { name: "apple-admin", path: "/apple-admin" }),
      ).rejects.toMatchObject(refusal);
    }
    await expect(listCatalogApplications(db, null)).rejects.toMatchObject({
      code: "unauthenticated",
    });
    expect(slugs(await listApplications(db, admin, {}))).toEqual([
      "billing",
      "grafana",
      "payments-2",
    ]);
    expect((await getApplication(db, admin, billing)).name).toBe("Billing");
    expect(
      await Promise.all([entitlementState(billingView), entitlementState(portalUser)]),
    ).toEqual(states);
    expect(await applicationEvents()).toHaveLength(events);
  }, 30_000);

  it("updates the fields, clears the optional ones and records before and after", async () => {
    const events = (await applicationEvents()).length;
    const before = await getApplication(db, admin, billing);
    clock.advanceBy(MINUTE);
    const updated = await updateApplication(
      db,
      admin,
      billing,
      { name: "Billing service", mark: null },
      options,
    );
    expect(updated).toEqual({
      ...before,
      name: "Billing service",
      mark: null,
      updatedAt: "2026-08-01T10:01:00.000Z",
    });
    const renamed = await updateApplication(
      db,
      admin,
      billing,
      { slug: "invoicing", description: null },
      options,
    );
    expect(renamed).toEqual({
      ...updated,
      slug: "invoicing",
      description: undefined,
    });
    expect("description" in renamed).toBe(false);
    expect(await getApplication(db, admin, billing)).toEqual(renamed);

    await expect(
      updateApplication(db, admin, billing, { slug: "grafana" }, options),
    ).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "slug", message: "application_slug_taken" }] },
    });
    await expect(updateApplication(db, admin, billing, {}, options)).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "root", message: "application_update_empty" }] },
    });
    await expect(
      updateApplication(db, admin, billing, { name: "Bad\u0007name" }, options),
    ).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "name", message: "invalid_application_name" }] },
    });
    await expect(
      updateApplication(db, admin, MISSING_APPLICATION_ID, { name: "Nobody" }, options),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      updateApplication(db, admin, "invoicing", { name: "Nobody" }, options),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await getApplication(db, admin, billing)).toEqual(renamed);

    const stored = { slug: "invoicing", name: "Billing service", mark: null, description: null };
    expect((await applicationEvents()).slice(events)).toEqual([
      event("updated", {
        applicationId: billing,
        before: {
          slug: "billing",
          name: "Billing",
          mark: "receipt",
          description: "Invoices and payments",
        },
        after: {
          ...stored,
          slug: "billing",
          name: "Billing service",
          description: "Invoices and payments",
        },
      }),
      event("updated", {
        applicationId: billing,
        before: {
          ...stored,
          slug: "billing",
          name: "Billing service",
          description: "Invoices and payments",
        },
        after: stored,
      }),
    ]);
  }, 30_000);

  it("counts the linked access items and detaches them when the application is deleted", async () => {
    const events = (await applicationEvents()).length;
    const before = await Promise.all([
      entitlementState(billingView),
      entitlementState(billingEdit),
      entitlementState(grafanaView),
    ]);
    const assigned = await assignEntitlementsApplication(
      db,
      admin,
      { entitlementIds: [billingEdit, billingView], applicationId: billing },
      options,
    );
    expect(assigned).toEqual({
      entitlementIds: [billingView, billingEdit],
      applicationId: billing,
      changed: 2,
    });
    expect((await getApplication(db, admin, billing)).entitlementsCount).toBe(2);
    expect(await entitlementState(billingView)).toEqual({
      application_id: billing,
      revision: (before[0]?.revision ?? 0) + 1,
    });

    clock.advanceBy(MINUTE);
    expect(await deleteApplication(db, admin, billing, options)).toEqual({
      deleted: true,
      id: billing,
      detachedEntitlements: 2,
    });
    for (const id of [billingView, billingEdit]) {
      expect(await entitlementState(id)).toMatchObject({ application_id: null });
    }
    expect((await entitlementState(billingView))?.revision).toBe((before[0]?.revision ?? 0) + 2);
    expect((await entitlementState(billingEdit))?.revision).toBe((before[1]?.revision ?? 0) + 2);
    expect(await entitlementState(grafanaView)).toEqual(before[2]);
    await expect(getApplication(db, admin, billing)).rejects.toMatchObject({ code: "not_found" });

    const grafana = (await listApplications(db, admin, { q: "grafana" })).items[0];
    if (!grafana) throw new Error("Missing grafana application");
    expect(await deleteApplication(db, admin, grafana.id, options)).toEqual({
      deleted: true,
      id: grafana.id,
      detachedEntitlements: 0,
    });
    await expect(deleteApplication(db, admin, grafana.id, options)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(deleteApplication(db, admin, "grafana", options)).rejects.toMatchObject({
      code: "not_found",
    });

    expect((await applicationEvents()).slice(events)).toEqual([
      linkEvent("assigned", {
        applicationId: billing,
        applicationSlug: "invoicing",
        entitlements: [
          { id: billingView, previousApplicationId: null },
          { id: billingEdit, previousApplicationId: null },
        ],
      }),
      event("deleted", {
        applicationId: billing,
        before: { slug: "invoicing", name: "Billing service", mark: null, description: null },
        after: null,
        detachedEntitlementIds: [billingView, billingEdit],
      }),
      event("deleted", {
        applicationId: grafana.id,
        before: { slug: "grafana", name: "Grafana", mark: null, description: null },
        after: null,
        detachedEntitlementIds: [],
      }),
    ]);
  }, 30_000);

  it("reassigns and unassigns in bulk and records the previous link of each changed item", async () => {
    const events = (await applicationEvents()).length;
    const analytics = await createApplication(
      db,
      admin,
      { slug: "analytics", name: "Analytics" },
      options,
    );
    const team = await createApplication(db, admin, { slug: "team", name: "Team" }, options);
    const bulk = await assignEntitlementsApplication(
      db,
      admin,
      { entitlementIds: [portalUser, grafanaView, grafanaView], applicationId: analytics.id },
      options,
    );
    expect(bulk).toEqual({
      entitlementIds: [grafanaView, portalUser],
      applicationId: analytics.id,
      changed: 2,
    });
    const unassigned = await assignEntitlementsApplication(
      db,
      admin,
      { entitlementIds: [grafanaView, billingView], applicationId: null },
      options,
    );
    expect(unassigned).toEqual({
      entitlementIds: [billingView, grafanaView],
      applicationId: null,
      changed: 1,
    });
    expect(
      await assignEntitlementsApplication(
        db,
        admin,
        { entitlementIds: [billingView], applicationId: null },
        options,
      ),
    ).toEqual({
      entitlementIds: [billingView],
      applicationId: null,
      changed: 0,
    });
    const single = await assignEntitlementsApplication(
      db,
      admin,
      { entitlementIds: [portalUser], applicationId: team.id },
      options,
    );
    expect(single).toEqual({ entitlementIds: [portalUser], applicationId: team.id, changed: 1 });
    expect(await Promise.all([grafanaView, portalUser].map((id) => entitlementState(id)))).toEqual([
      { application_id: null, revision: 3 },
      { application_id: team.id, revision: 3 },
    ]);
    expect((await getApplication(db, admin, analytics.id)).entitlementsCount).toBe(0);

    expect((await applicationEvents()).slice(events)).toEqual([
      createdEvent(analytics.id, {
        slug: "analytics",
        name: "Analytics",
        mark: null,
        description: null,
      }),
      createdEvent(team.id, { slug: "team", name: "Team", mark: null, description: null }),
      linkEvent("assigned", {
        applicationId: analytics.id,
        applicationSlug: "analytics",
        entitlements: [
          { id: grafanaView, previousApplicationId: null },
          { id: portalUser, previousApplicationId: null },
        ],
      }),
      linkEvent("unassigned", {
        applicationId: null,
        entitlements: [{ id: grafanaView, previousApplicationId: analytics.id }],
      }),
      linkEvent("unassigned", { applicationId: null, entitlements: [] }, billingView),
      linkEvent(
        "assigned",
        {
          applicationId: team.id,
          applicationSlug: "team",
          entitlements: [{ id: portalUser, previousApplicationId: analytics.id }],
        },
        portalUser,
      ),
    ]);
  }, 30_000);

  it("changes nothing when an access item or the application is unknown", async () => {
    const events = (await applicationEvents()).length;
    const before = await Promise.all([entitlementState(grafanaView), entitlementState(portalUser)]);
    const team = (await listApplications(db, admin, { q: "team" })).items[0];
    if (!team) throw new Error("Missing team application");
    const refused = { code: "not_found" };
    await expect(
      assignEntitlementsApplication(
        db,
        admin,
        { entitlementIds: [grafanaView, 999_999], applicationId: team.id },
        options,
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      assignEntitlementsApplication(
        db,
        admin,
        { entitlementIds: [grafanaView], applicationId: MISSING_APPLICATION_ID },
        options,
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      assignEntitlementsApplication(
        db,
        admin,
        { entitlementIds: [grafanaView], applicationId: "team" },
        options,
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      assignEntitlementsApplication(
        db,
        admin,
        { entitlementIds: [], applicationId: null },
        options,
      ),
    ).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "entitlementIds", message: "entitlements_required" }] },
    });
    await expect(
      assignEntitlementsApplication(
        db,
        admin,
        { entitlementIds: [0], applicationId: null },
        options,
      ),
    ).rejects.toMatchObject({ code: "validation" });
    expect(
      await Promise.all([entitlementState(grafanaView), entitlementState(portalUser)]),
    ).toEqual(before);
    expect(await applicationEvents()).toHaveLength(events);
  }, 30_000);

  it("waits for rows another writer holds and reads the previous link only under the lock", async () => {
    const holder = openNamedDb(tdb.appUrl, "apps81-lock-holder", { lockTimeoutMs: 5_000 });
    const writer = openNamedDb(tdb.appUrl, "apps81-lock-writer", { lockTimeoutMs: 5_000 });
    const bySlug = async (slug: string) => {
      const application = (await listApplications(db, admin, { q: slug })).items.find(
        (item) => item.slug === slug,
      );
      if (!application) throw new Error(`Missing ${slug} application`);
      return application.id;
    };
    const analytics = await bySlug("analytics");
    const team = await bySlug("team");
    const obsolete = await createApplication(
      db,
      admin,
      { slug: "obsolete", name: "Obsolete" },
      options,
    );
    const pending: Promise<unknown>[] = [];
    const settle = <T>(promise: Promise<T>) => {
      let settled = false;
      const tracked = promise.finally(() => {
        settled = true;
      });
      pending.push(tracked);
      return { outcome: Promise.allSettled([tracked]), settled: () => settled };
    };
    const waits = (blocked: { settled: () => boolean }) =>
      waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "apps81-lock-writer",
        blocker: "apps81-lock-holder",
        settled: blocked.settled,
      });
    const assignToAnalytics = (entitlementId: number) =>
      settle(
        assignEntitlementsApplication(
          writer,
          admin,
          { entitlementIds: [entitlementId], applicationId: analytics },
          options,
        ),
      );
    let held: HeldTransaction | undefined;
    const hold = (body: Parameters<typeof holdTransaction>[1]) => {
      held = holdTransaction(holder, body);
      return held;
    };

    try {
      // A concurrent rename holds the application row.
      const rename = hold(async (trx) => {
        await sql`SELECT id FROM application WHERE id = ${analytics}::uuid FOR UPDATE`.execute(trx);
      });
      await rename.held;
      const behindRename = assignToAnalytics(billingEdit);
      expect(await waits(behindRename)).toBe("waited");
      rename.release();
      expect(await behindRename.outcome).toMatchObject([
        { status: "fulfilled", value: { changed: 1 } },
      ]);
      await rename.done;

      // A concurrent edit holds the access item row; the previous link is the one it stored.
      const itemEdit = hold(async (trx) => {
        await sql`SELECT id FROM entitlement WHERE id = ${grafanaView}::bigint FOR UPDATE`.execute(
          trx,
        );
        await sql`UPDATE entitlement SET application_id = ${team}::uuid WHERE id = ${grafanaView}::bigint`.execute(
          trx,
        );
      });
      await itemEdit.held;
      const behindEdit = assignToAnalytics(grafanaView);
      expect(await waits(behindEdit)).toBe("waited");
      itemEdit.release();
      expect(await behindEdit.outcome).toMatchObject([
        { status: "fulfilled", value: { changed: 1 } },
      ]);
      await itemEdit.done;
      expect(await entitlementState(grafanaView)).toEqual({
        application_id: analytics,
        revision: 4,
      });
      expect((await applicationEvents()).at(-1)).toMatchObject({
        details: {
          applicationAction: "assigned",
          entitlements: [{ id: grafanaView, previousApplicationId: team }],
        },
      });

      // A delete waits behind an assignment that holds the application row.
      const assignment = hold(async (trx) => {
        await sql`SELECT id FROM application WHERE id = ${obsolete.id}::uuid FOR KEY SHARE`.execute(
          trx,
        );
      });
      await assignment.held;
      const behindAssignment = settle(deleteApplication(writer, admin, obsolete.id, options));
      expect(await waits(behindAssignment)).toBe("waited");
      assignment.release();
      expect(await behindAssignment.outcome).toMatchObject([
        { status: "fulfilled", value: { deleted: true, id: obsolete.id, detachedEntitlements: 0 } },
      ]);
      await assignment.done;

      // An assignment that waited for a delete reports the application as missing.
      const removal = hold(async (trx) => {
        await sql`SELECT id FROM application WHERE id = ${analytics}::uuid FOR UPDATE`.execute(trx);
        await sql`DELETE FROM application WHERE id = ${analytics}::uuid`.execute(trx);
      });
      await removal.held;
      const events = (await applicationEvents()).length;
      const behindRemoval = assignToAnalytics(grafanaView);
      expect(await waits(behindRemoval)).toBe("waited");
      removal.release();
      expect(await behindRemoval.outcome).toMatchObject([
        { status: "rejected", reason: { code: "not_found" } },
      ]);
      await removal.done;
      expect(await applicationEvents()).toHaveLength(events);
    } finally {
      held?.release();
      await Promise.allSettled(pending);
      await Promise.allSettled([holder.destroy(), writer.destroy()]);
    }
    // The foreign key detached both items when the holder deleted the application.
    expect(await Promise.all([grafanaView, billingEdit].map((id) => entitlementState(id)))).toEqual(
      [
        { application_id: null, revision: 4 },
        { application_id: null, revision: 4 },
      ],
    );
  }, 30_000);

  it("lists the directory in name order with search and cursor pagination", async () => {
    for (const [slug, name, description] of [
      ["zebra", "Zebra", undefined],
      ["banana", "Banana", "Yellow fruit"],
      ["apricot", "Apricot", undefined],
      ["apple", "Apple", undefined],
    ] as const) {
      await createApplication(db, admin, { slug, name, description }, options);
    }
    const all = await listApplications(db, admin, {});
    expect(all).toEqual({ items: expect.any(Array), nextCursor: null });
    expect(slugs(all)).toEqual(["apple", "apricot", "banana", "payments-2", "team", "zebra"]);
    expect(all.items.find((application) => application.slug === "team")).toMatchObject({
      entitlementsCount: 1,
    });
    expect(slugs(await listApplications(db, admin, { limit: 1_000 }))).toEqual(slugs(all));
    expect(slugs(await listApplications(db, admin, { limit: 0 }))).toEqual(["apple"]);

    const first = await listApplications(db, admin, { limit: 2 });
    const second = await listApplications(db, admin, { limit: 2, cursor: first.nextCursor ?? "" });
    const third = await listApplications(db, admin, { limit: 2, cursor: second.nextCursor ?? "" });
    expect([first.items.length, second.items.length, third.items.length]).toEqual([2, 2, 2]);
    expect([...slugs(first), ...slugs(second), ...slugs(third)]).toEqual(slugs(all));
    expect([first.nextCursor !== null, second.nextCursor !== null, third.nextCursor]).toEqual([
      true,
      true,
      null,
    ]);

    expect(slugs(await listApplications(db, admin, { q: "APR" }))).toEqual(["apricot"]);
    expect(slugs(await listApplications(db, admin, { q: "zeb" }))).toEqual(["zebra"]);
    expect(slugs(await listApplications(db, admin, { q: "FRUIT" }))).toEqual(["banana"]);
    expect(slugs(await listApplications(db, admin, { q: "%" }))).toEqual([]);
    const invalidCursor = {
      code: "validation",
      details: { issues: [{ path: "cursor", message: "Invalid pagination cursor" }] },
    };
    await expect(listApplications(db, admin, { cursor: "not-a-cursor" })).rejects.toMatchObject(
      invalidCursor,
    );
    // PostgreSQL rejects NUL bytes in text parameters, so the cursor is refused before the query.
    const nulCursor = (name: string) =>
      Buffer.from(
        JSON.stringify({ name, id: "00000000-0000-4000-8000-000000000000" }),
        "utf8",
      ).toString("base64url");
    await expect(
      listApplications(db, admin, { cursor: nulCursor("a\u0000b") }),
    ).rejects.toMatchObject(invalidCursor);
  }, 30_000);

  it("lists the application summaries for every signed-in caller in name order", async () => {
    const expected: ApplicationSummary[] = (await listApplications(db, admin, {})).items.map(
      ({ id, slug, name, mark }) => ({ id, slug, name, mark }),
    );
    const page = await listCatalogApplications(db, user);
    expect(page).toEqual({
      items: expected.map((item) => ({ ...item, systemCodes: [] })),
    });
    expect(JSON.stringify(page)).not.toMatch(/entitlementsCount|description|createdAt/);
    expect(await listCatalogApplications(db, admin)).toEqual({
      items: expected.map((item) => ({
        ...item,
        systemCodes: item.slug === "team" ? ["applications-core"] : [],
      })),
    });
  }, 30_000);

  it("matches an imported group to one application of the directory or to none", async () => {
    const items = (await listApplications(db, admin, {})).items;
    const summary = (slug: string): ApplicationSummary | null => {
      const found = items.find((application) => application.slug === slug);
      return found ? { id: found.id, slug: found.slug, name: found.name, mark: found.mark } : null;
    };
    for (const [name, path, expected] of [
      ["apple-admin", "/apple-admin", summary("apple")],
      ["banana", "/fruit/banana-admins", summary("banana")],
      ["Apricot", "/apricot", summary("apricot")],
      ["Zebra", "", summary("zebra")],
      ["", "/team/zebra-admins", summary("zebra")],
      ["unknown-admin", "/unknown-admin", null],
      ["", "", null],
    ] as const) {
      expect([
        `${name} | ${path}`,
        await matchImportApplication(db, admin, { name, path }),
      ]).toEqual([`${name} | ${path}`, { application: expected }]);
    }
  }, 30_000);

  const directory = [
    { id: "a-airflow", slug: "airflow", name: "Apache Airflow" },
    { id: "a-billing", slug: "billing", name: "Billing" },
    { id: "a-team", slug: "team", name: "Team" },
    { id: "a-acme", slug: "acme", name: "Acme" },
    { id: "a-acme-platform", slug: "acme-platform", name: "Acme Platform" },
  ];

  it("resolves the application of an imported group from its path, its name and the directory", () => {
    const cases: [string, string, string | null][] = [
      ["admin", "/airflow/admin", "a-airflow"],
      ["Admins", "/airflow/admins", "a-airflow"],
      ["portal", "/clients/acme/portal", "a-acme"],
      ["Administrators", "/AirFlow/admin", "a-airflow"],
      ["airflow-admin", "/airflow-admin", "a-airflow"],
      ["airflow-admins", "/airflow-admin", "a-airflow"],
      ["billing_admin", "/billing_admin", "a-billing"],
      ["billing:admin", "/billing:admin", "a-billing"],
      ["Airflow administrators", "/airflow-admin", "a-airflow"],
      ["airflow-admin", "/team/airflow-admin", "a-airflow"],
      ["acme-platform", "/acme-platform", "a-acme-platform"],
      ["acme-platform-admin", "/acme-platform-admin", "a-acme-platform"],
      ["Acme", "/acme", "a-acme"],
      ["Team", "/team-admin", "a-team"],
      ["billing-support", "/billing-support", null],
      ["admin", "/admin", null],
      ["airflow-admin", "/airflow-admin/", "a-airflow"],
      ["биллинг-админ", "/биллинг/админ", null],
      ["", "", null],
    ];
    for (const [name, path, expected] of cases) {
      expect([
        `${name} | ${path}`,
        resolveImportApplication({ name, path, existingApplications: directory }),
      ]).toEqual([`${name} | ${path}`, expected]);
    }
    // Two applications with the same name leave the group unassigned.
    expect(
      resolveImportApplication({
        name: "Portal",
        path: "/portal",
        existingApplications: [
          { id: "p1", slug: "portal-one", name: "Portal" },
          { id: "p2", slug: "portal-two", name: "Portal" },
        ],
      }),
    ).toBeNull();
    expect(
      resolveImportApplication({ name: "admin", path: "/airflow/admin", existingApplications: [] }),
    ).toBeNull();

    // A name and a path that name two different applications on one level leave the group unassigned.
    const withPortal = [...directory, { id: "a-portal", slug: "portal", name: "Portal" }];
    for (const [name, path] of [
      ["Billing", "/portal"],
      ["billing-admin", "/portal-admin"],
    ] as const) {
      expect(resolveImportApplication({ name, path, existingApplications: withPortal })).toBeNull();
    }
    expect(
      resolveImportApplication({
        name: "portal-admin",
        path: "/portal-admins",
        existingApplications: withPortal,
      }),
    ).toBe("a-portal");
  });

  it("assigns the application resolved for an imported group", async () => {
    const items = (await listApplications(db, admin, {})).items;
    const resolved = resolveImportApplication({
      name: "apple-admin",
      path: "/apple-admin",
      existingApplications: items,
    });
    const apple = items.find((application) => application.slug === "apple")?.id ?? null;
    expect(resolved).toEqual(apple);
    if (!resolved) throw new Error("Expected the apple application");
    const assigned = await assignEntitlementsApplication(
      db,
      admin,
      { entitlementIds: [billingEdit], applicationId: resolved },
      options,
    );
    expect(assigned).toEqual({
      entitlementIds: [billingEdit],
      applicationId: resolved,
      changed: 1,
    });
    expect(await entitlementState(billingEdit)).toEqual({ application_id: resolved, revision: 5 });
    expect((await applicationEvents()).at(-1)).toMatchObject({
      object_type: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      object_id: billingEdit,
      details: {
        applicationAction: "assigned",
        applicationId: resolved,
        applicationSlug: "apple",
        entitlements: [{ id: billingEdit, previousApplicationId: null }],
      },
    });
  }, 30_000);
});
