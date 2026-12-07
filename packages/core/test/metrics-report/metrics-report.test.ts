import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { metricsReportResponseSchema } from "@dopusk/contract";
import { syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  AppError,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  formatMetricsReportCsv,
  getMetricsReport,
  parseBaselineSearchParams,
} from "../../src/index";

describe("core metrics report", () => {
  let db: TestDatabase;
  const clock = new ManualClock("2026-11-30T12:00:00.000Z");

  const adminActor: Actor = {
    kind: "user",
    userId: "admin-user-1",
    personId: 1,
    login: "admin.metrics",
    role: "admin",
    locale: "en",
  };
  const employeeActor: Actor = {
    kind: "user",
    userId: "emp-user-1",
    personId: 2,
    login: "emp.metrics",
    role: "user",
    locale: "en",
  };

  beforeAll(async () => {
    db = await createTestDatabase();

    await syncTargetSystems(db.ownerDb, [
      {
        code: "keycloak",
        name: "Keycloak",
        type: "keycloak",
        connection: { baseUrl: "https://idp.example.com", realm: "main" },
        secrets: { clientSecret: "KC_METRICS_CORE_TEST" },
        mark: 0,
        reconcileCeiling: "observe",
      },
    ]);
    const system = await db.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();

    const insertedPeople = await db.appDb
      .insertInto("person")
      .values([
        { login: "admin.metrics", full_name: "Admin Metrics", email: "admin@example.com" },
        { login: "emp.metrics", full_name: "Emp Metrics", email: "emp@example.com" },
        { login: "approver.one", full_name: "Approver One", email: "ap1@example.com" },
        { login: "approver.two", full_name: "Approver Two", email: "ap2@example.com" },
      ])
      .returning(["id", "login"])
      .execute();

    const adminId = insertedPeople.find((p) => p.login === "admin.metrics")?.id ?? "1";
    const empId = insertedPeople.find((p) => p.login === "emp.metrics")?.id ?? "2";
    const ap1Id = insertedPeople.find((p) => p.login === "approver.one")?.id ?? "3";
    const ap2Id = insertedPeople.find((p) => p.login === "approver.two")?.id ?? "4";

    const entitlements = await db.appDb
      .insertInto("entitlement")
      .values([
        {
          system_id: system.id,
          code: "grp-1",
          name: "Group 1",
          external_ref: { object: "/grp-1" },
        },
        {
          system_id: system.id,
          code: "grp-2",
          name: "Group 2",
          external_ref: { object: "/grp-2" },
        },
        {
          system_id: system.id,
          code: "grp-3",
          name: "Group 3",
          external_ref: { object: "/grp-3" },
        },
        {
          system_id: system.id,
          code: "grp-4",
          name: "Group 4",
          external_ref: { object: "/grp-4" },
        },
        {
          system_id: system.id,
          code: "grp-5",
          name: "Group 5",
          external_ref: { object: "/grp-5" },
        },
        {
          system_id: system.id,
          code: "grp-6",
          name: "Group 6",
          external_ref: { object: "/grp-6" },
        },
      ])
      .returning(["id", "code"])
      .execute();

    const entByCode = new Map(entitlements.map((e) => [e.code, e.id]));
    const e1 = entByCode.get("grp-1") as string;
    const e2 = entByCode.get("grp-2") as string;
    const e3 = entByCode.get("grp-3") as string;
    const e4 = entByCode.get("grp-4") as string;
    const e5 = entByCode.get("grp-5") as string;
    const e6 = entByCode.get("grp-6") as string;

    const extAccount = await db.appDb
      .insertInto("external_account")
      .values({
        system_id: system.id,
        external_id: "kc-emp-1",
        login: "emp.metrics",
        person_id: empId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Create 5 access requests + 2 completed offboarding requests + 1 in-progress offboarding + 1 out-of-period request
    const requests = await db.appDb
      .insertInto("request")
      .values([
        {
          kind: "access",
          author_id: empId,
          beneficiary_id: empId,
          justification: "req-1",
          status: "completed",
          created_at: new Date("2026-11-10T10:00:00.000Z"),
        },
        {
          kind: "access",
          author_id: empId,
          beneficiary_id: empId,
          justification: "req-2",
          status: "completed",
          created_at: new Date("2026-11-12T10:00:00.000Z"),
        },
        {
          kind: "access",
          author_id: empId,
          beneficiary_id: empId,
          justification: "req-3",
          status: "completed",
          created_at: new Date("2026-11-15T10:00:00.000Z"),
        },
        {
          kind: "access",
          author_id: empId,
          beneficiary_id: empId,
          justification: "req-4",
          status: "completed",
          created_at: new Date("2026-11-05T10:00:00.000Z"),
        },
        {
          kind: "access",
          author_id: empId,
          beneficiary_id: empId,
          justification: "req-5-no-approver",
          status: "completed",
          created_at: new Date("2026-11-20T09:59:00.000Z"),
        },
        {
          kind: "offboarding",
          author_id: adminId,
          beneficiary_id: ap1Id,
          justification: "offboard-1",
          status: "completed",
          created_at: new Date("2026-11-11T10:00:00.000Z"),
          closed_at: new Date("2026-11-11T10:00:12.000Z"),
        },
        {
          kind: "offboarding",
          author_id: adminId,
          beneficiary_id: ap2Id,
          justification: "offboard-2",
          status: "completed",
          created_at: new Date("2026-11-14T10:00:00.000Z"),
          closed_at: new Date("2026-11-14T10:00:32.000Z"),
        },
        {
          kind: "offboarding",
          author_id: adminId,
          beneficiary_id: empId,
          justification: "offboard-3-open",
          status: "in_progress",
          created_at: new Date("2026-11-16T10:00:00.000Z"),
          closed_at: null,
        },
        {
          kind: "access",
          author_id: empId,
          beneficiary_id: empId,
          justification: "req-old",
          status: "completed",
          created_at: new Date("2026-10-01T10:00:00.000Z"),
        },
      ])
      .returning(["id", "justification"])
      .execute();

    const reqByJust = new Map(requests.map((r) => [r.justification, r.id]));

    const reqItems = await db.appDb
      .insertInto("request_item")
      .values([
        { request_id: reqByJust.get("req-1") as string, entitlement_id: e1, status: "provisioned" },
        { request_id: reqByJust.get("req-2") as string, entitlement_id: e2, status: "provisioned" },
        { request_id: reqByJust.get("req-3") as string, entitlement_id: e3, status: "provisioned" },
        { request_id: reqByJust.get("req-4") as string, entitlement_id: e4, status: "provisioned" },
        {
          request_id: reqByJust.get("req-5-no-approver") as string,
          entitlement_id: e5,
          status: "provisioned",
        },
        {
          request_id: reqByJust.get("req-old") as string,
          entitlement_id: e6,
          status: "provisioned",
        },
      ])
      .returning(["id", "entitlement_id"])
      .execute();

    const itemByEnt = new Map(reqItems.map((i) => [i.entitlement_id, i.id]));
    const i1 = itemByEnt.get(e1) as string;
    const i2 = itemByEnt.get(e2) as string;
    const i3 = itemByEnt.get(e3) as string;
    const i4 = itemByEnt.get(e4) as string;
    const i5 = itemByEnt.get(e5) as string;
    const i6 = itemByEnt.get(e6) as string;

    await db.appDb
      .insertInto("approval")
      .values([
        {
          request_item_id: i1,
          step: 1,
          approver_id: ap1Id,
          decision: "approved",
          decided_at: new Date("2026-11-10T10:01:00.000Z"),
        },
        {
          request_item_id: i2,
          step: 1,
          approver_id: ap1Id,
          decision: "approved",
          decided_at: new Date("2026-11-12T10:00:30.000Z"),
        },
        {
          request_item_id: i2,
          step: 2,
          approver_id: ap2Id,
          decision: "approved",
          decided_at: new Date("2026-11-12T10:02:00.000Z"),
        },
        {
          request_item_id: i3,
          step: 1,
          approver_id: ap1Id,
          decision: "approved",
          decided_at: new Date("2026-11-15T10:00:20.000Z"),
        },
        {
          request_item_id: i4,
          step: 1,
          approver_id: ap1Id,
          decision: "approved",
          decided_at: new Date("2026-11-05T10:00:10.000Z"),
        },
      ])
      .execute();

    const insertedGrants = await db.appDb
      .insertInto("access_grant")
      .values([
        {
          person_id: empId,
          entitlement_id: e1,
          request_item_id: i1,
          origin: "request",
          status: "active",
          valid_from: new Date("2026-11-10T10:01:00.000Z"),
          expires_at: new Date("2026-12-10T10:01:00.000Z"),
        },
        {
          person_id: empId,
          entitlement_id: e2,
          request_item_id: i2,
          origin: "request",
          status: "active",
          valid_from: new Date("2026-11-12T10:02:00.000Z"),
          expires_at: null,
        },
        {
          person_id: empId,
          entitlement_id: e3,
          request_item_id: i3,
          origin: "request",
          status: "active",
          valid_from: new Date("2026-11-15T10:00:40.000Z"),
          expires_at: null,
        },
        {
          person_id: empId,
          entitlement_id: e4,
          request_item_id: i4,
          origin: "request",
          status: "revoked",
          valid_from: new Date("2026-11-05T10:00:10.000Z"),
          expires_at: new Date("2026-11-06T10:00:00.000Z"),
          revoked_at: new Date("2026-11-06T10:00:15.000Z"),
          revoke_reason: "expired",
        },
        {
          person_id: ap1Id,
          entitlement_id: e4,
          request_item_id: null,
          origin: "import",
          status: "revoked",
          valid_from: new Date("2026-11-02T08:00:00.000Z"),
          expires_at: new Date("2026-11-08T08:00:00.000Z"),
          revoked_at: new Date("2026-11-08T08:00:25.000Z"),
          revoke_reason: "expired",
        },
        {
          person_id: ap2Id,
          entitlement_id: e6,
          request_item_id: null,
          origin: "import",
          status: "active",
          valid_from: new Date("2026-11-18T09:00:00.000Z"),
          expires_at: null,
        },
        {
          person_id: empId,
          entitlement_id: e5,
          request_item_id: i5,
          origin: "request",
          status: "active",
          valid_from: new Date("2026-11-20T10:00:00.000Z"),
          expires_at: null,
        },
        // Out-of-period old grant (must not count in November period)
        {
          person_id: ap1Id,
          entitlement_id: e6,
          request_item_id: i6,
          origin: "request",
          status: "active",
          valid_from: new Date("2026-10-01T10:05:00.000Z"),
          expires_at: null,
        },
      ])
      .returning(["id", "entitlement_id", "person_id"])
      .execute();

    const g1 = insertedGrants.find((g) => g.entitlement_id === e1)?.id as string;
    const g2 = insertedGrants.find((g) => g.entitlement_id === e2)?.id as string;
    const g4 = insertedGrants.find((g) => g.entitlement_id === e4 && g.person_id === empId)
      ?.id as string;

    const run = await db.appDb
      .insertInto("reconcile_run")
      .values({
        system_id: system.id,
        started_at: new Date("2026-11-10T00:00:00.000Z"),
        finished_at: new Date("2026-11-10T00:01:00.000Z"),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db.appDb
      .insertInto("drift_event")
      .values([
        {
          run_id: run.id,
          entitlement_id: e1,
          kind: "extra",
          external_account_id: extAccount.id,
          detected_at: new Date("2026-11-10T12:00:00.000Z"),
          resolved_at: new Date("2026-11-10T13:00:00.000Z"),
          resolution: "enforced",
        },
        {
          run_id: run.id,
          entitlement_id: e2,
          kind: "extra",
          external_account_id: extAccount.id,
          detected_at: new Date("2026-11-11T12:00:00.000Z"),
        },
        {
          run_id: run.id,
          entitlement_id: e4,
          kind: "missing",
          grant_id: g4,
          detected_at: new Date("2026-11-12T12:00:00.000Z"),
          resolved_at: new Date("2026-11-12T13:00:00.000Z"),
          resolution: "disappeared",
        },
        {
          run_id: run.id,
          entitlement_id: e1,
          kind: "missing",
          grant_id: g1,
          detected_at: new Date("2026-11-24T12:00:00.000Z"),
        },
        {
          run_id: run.id,
          entitlement_id: e2,
          kind: "object",
          detected_at: new Date("2026-11-25T12:00:00.000Z"),
        },
        // Out-of-period drift event
        {
          run_id: run.id,
          entitlement_id: e2,
          kind: "missing",
          grant_id: g2,
          detected_at: new Date("2026-10-15T12:00:00.000Z"),
        },
      ])
      .execute();

    await db.appDb
      .insertInto("audit_event")
      .values([
        {
          occurred_at: new Date("2026-11-10T10:01:10.000Z"),
          actor_kind: "system",
          actor_login: "system",
          action: AUDIT_ACTION.GRANT_ACTIVATED,
          object_type: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          object_id: g1,
          details: { status: "active" },
        },
        {
          occurred_at: new Date("2026-11-12T10:02:30.000Z"),
          actor_kind: "system",
          actor_login: "system",
          action: AUDIT_ACTION.GRANT_ACTIVATED,
          object_type: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          object_id: g2,
          details: { status: "active" },
        },
        {
          occurred_at: new Date("2026-11-13T10:00:00.000Z"),
          actor_kind: "system",
          actor_login: "system",
          action: AUDIT_ACTION.GRANT_ACTIVATED,
          object_type: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          object_id: g2,
          details: { status: "active", verification: true },
        },
        {
          occurred_at: new Date("2026-11-05T10:05:00.000Z"),
          actor_kind: "system",
          actor_login: "system",
          action: AUDIT_ACTION.GRANT_ACTIVATED,
          object_type: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          object_id: g4,
          details: { status: "active" },
        },
        {
          occurred_at: new Date("2026-11-03T10:00:00.000Z"),
          actor_kind: "user",
          actor_id: adminId,
          actor_login: "admin.metrics",
          action: AUDIT_ACTION.CATALOG_CHANGED,
          object_type: AUDIT_OBJECT_TYPE.ENTITLEMENT,
          object_id: e1,
          details: {},
        },
        {
          occurred_at: new Date("2026-11-04T10:00:00.000Z"),
          actor_kind: "system",
          actor_login: "system",
          action: AUDIT_ACTION.GROUP_CREATED,
          object_type: AUDIT_OBJECT_TYPE.ENTITLEMENT,
          object_id: e1,
          details: {},
        },
        {
          occurred_at: new Date("2026-11-05T10:00:00.000Z"),
          actor_kind: "system",
          actor_login: "system",
          action: AUDIT_ACTION.GROUP_ROLES_CHANGED,
          object_type: AUDIT_OBJECT_TYPE.ENTITLEMENT,
          object_id: e1,
          details: {},
        },
        // Out-of-period catalog change
        {
          occurred_at: new Date("2026-10-15T10:00:00.000Z"),
          actor_kind: "user",
          actor_id: adminId,
          actor_login: "admin.metrics",
          action: AUDIT_ACTION.CATALOG_CHANGED,
          object_type: AUDIT_OBJECT_TYPE.ENTITLEMENT,
          object_id: e1,
          details: {},
        },
        {
          occurred_at: new Date("2026-11-02T07:50:00.000Z"),
          actor_kind: "user",
          actor_id: adminId,
          actor_login: "admin.metrics",
          action: AUDIT_ACTION.IMPORT_APPLIED,
          object_type: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
          object_id: system.id,
          details: { created: 2, skipped: 1 },
        },
        {
          occurred_at: new Date("2026-11-02T08:00:00.000Z"),
          actor_kind: "user",
          actor_id: adminId,
          actor_login: "admin.metrics",
          action: AUDIT_ACTION.IMPORT_APPLIED,
          object_type: AUDIT_OBJECT_TYPE.ENTITLEMENT,
          object_id: e4,
          details: {
            system: "keycloak",
            code: "grp-4",
            created: 0,
            skipped: 0,
            orphans: 2,
            empty: false,
          },
        },
        {
          occurred_at: new Date("2026-11-02T08:00:00.000Z"),
          actor_kind: "user",
          actor_id: adminId,
          actor_login: "admin.metrics",
          action: AUDIT_ACTION.IMPORT_APPLIED,
          object_type: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
          object_id: system.id,
          details: { orphans: 2, extra: 1 },
        },
        {
          occurred_at: new Date("2026-11-18T09:00:00.000Z"),
          actor_kind: "user",
          actor_id: adminId,
          actor_login: "admin.metrics",
          action: AUDIT_ACTION.IMPORT_APPLIED,
          object_type: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
          object_id: system.id,
          details: { orphans: [{ externalId: "u-orphan" }], extra: 3 },
        },
      ])
      .execute();
  }, 120_000);

  afterAll(async () => {
    await db?.stop();
  }, 60_000);

  it("computes every pre-calculated metric, separates imported/perpetual grants, handles empty periods, and echoes baselines in JSON/CSV", async () => {
    await expect(getMetricsReport(db.appDb, employeeActor, {})).rejects.toThrow(AppError);

    const report = await getMetricsReport(
      db.appDb,
      adminActor,
      {
        from: "2026-11-01",
        to: "2026-11-30",
        baseline: {
          "requestToGrantDuration.medianMs": 3_600_000,
          manualStepsPerRequest: 4,
        },
      },
      { clock },
    );

    expect(metricsReportResponseSchema.parse(report)).toEqual({
      period: {
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-11-30T23:59:59.999Z",
      },
      requestToGrantDuration: {
        medianMs: 70_000,
        p90Ms: 240_000,
        maxMs: 300_000,
      },
      approvalToGrantDuration: {
        medianMs: 25_000,
        p90Ms: 212_000,
        maxMs: 290_000,
      },
      activeGrants: {
        total: 5,
        withExpiry: 1,
        perpetual: 4,
      },
      approverCoverage: {
        requestTotal: 5,
        requestWithApprover: 4,
        importedTotal: 2,
      },
      revocationDuration: {
        expiryMedianMs: 20_000,
        offboardingMedianMs: 22_000,
      },
      driftByWeek: [
        { weekStart: "2026-11-09", extra: 2, missing: 1, object: 0 },
        { weekStart: "2026-11-23", extra: 0, missing: 1, object: 1 },
      ],
      catalogChangesCount: 3,
      importCounts: {
        orphans: 3,
        extra: 4,
      },
      manualStepsPerRequest: 0,
      baseline: {
        "requestToGrantDuration.medianMs": 3_600_000,
        manualStepsPerRequest: 4,
      },
    });

    const csv = formatMetricsReportCsv(report);
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toBe("metric,before,after");
    expect(lines).toContain("requestToGrantDuration.medianMs,3600000,70000");
    expect(lines).toContain("activeGrants.withExpiry,,1");
    expect(lines).toContain("activeGrants.perpetual,,4");
    expect(lines).toContain("approverCoverage.requestWithApprover,,4");
    expect(lines).toContain("approverCoverage.importedTotal,,2");
    expect(lines).toContain("driftByWeek.2026-11-09.extra,,2");
    expect(lines).toContain("driftByWeek.2026-11-23.missing,,1");
    expect(lines).toContain("driftByWeek.2026-11-23.object,,1");
    expect(lines).toContain("manualStepsPerRequest,4,0");

    // Default period uses Clock (last 30 days ending at clock.now())
    const defaultPeriodReport = await getMetricsReport(db.appDb, adminActor, {}, { clock });
    expect(defaultPeriodReport.period).toEqual({
      from: "2026-10-31T12:00:00.000Z",
      to: "2026-11-30T12:00:00.000Z",
    });
    expect(defaultPeriodReport.baseline).toBeUndefined();

    // Empty period returns empty metrics, not an error
    const emptyReport = await getMetricsReport(
      db.appDb,
      adminActor,
      { from: "2027-01-01", to: "2027-01-31" },
      { clock },
    );
    expect(metricsReportResponseSchema.parse(emptyReport)).toEqual({
      period: {
        from: "2027-01-01T00:00:00.000Z",
        to: "2027-01-31T23:59:59.999Z",
      },
      requestToGrantDuration: { medianMs: null, p90Ms: null, maxMs: null },
      approvalToGrantDuration: { medianMs: null, p90Ms: null, maxMs: null },
      activeGrants: { total: 0, withExpiry: 0, perpetual: 0 },
      approverCoverage: { requestTotal: 0, requestWithApprover: 0, importedTotal: 0 },
      revocationDuration: { expiryMedianMs: null, offboardingMedianMs: null },
      driftByWeek: [],
      catalogChangesCount: 0,
      importCounts: { orphans: 0, extra: 0 },
      manualStepsPerRequest: 0,
    });
    const emptyCsv = formatMetricsReportCsv(emptyReport);
    expect(emptyCsv).toContain("requestToGrantDuration.medianMs,,\n");
    expect(emptyCsv).toContain("manualStepsPerRequest,,0\n");
  });

  it("ignores empty and whitespace-only baseline query values", () => {
    expect(
      parseBaselineSearchParams(new URLSearchParams("baseline.manualStepsPerRequest=%20")),
    ).toBeUndefined();
    expect(
      parseBaselineSearchParams(
        new URLSearchParams("baseline.manualStepsPerRequest=%20&baseline.catalogChangesCount=2"),
      ),
    ).toEqual({ catalogChangesCount: 2 });
  });
});
