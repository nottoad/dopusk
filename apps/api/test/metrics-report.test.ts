import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { errorEnvelopeSchema, metricsReportResponseSchema } from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-metrics-report-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-metrics-report-oidc-secret-value",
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
      clientSecret: KC_METRICS_TEST_SECRET
    reconcileCeiling: observe
notify:
  channels: []
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("Metrics report API", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let app: ApiApp;
  let currentActor: Actor | null = null;
  const clock = new ManualClock("2026-11-30T12:00:00.000Z");

  let adminActor: Actor;
  let employeeActor: Actor;
  let ownerActor: Actor;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    await syncTargetSystems(testDb.ownerDb, makeTestConfig().systems);
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();

    const people = await db
      .insertInto("person")
      .values([
        { login: "admin.api", full_name: "Admin Api", email: "admin.api@example.com" },
        { login: "emp.api", full_name: "Employee Api", email: "emp.api@example.com" },
        { login: "owner.api", full_name: "Owner Api", email: "owner.api@example.com" },
      ])
      .returning(["id", "login"])
      .execute();

    const adminId = Number(people.find((p) => p.login === "admin.api")?.id);
    const empId = Number(people.find((p) => p.login === "emp.api")?.id);
    const ownerId = Number(people.find((p) => p.login === "owner.api")?.id);

    await db
      .insertInto("system_owner")
      .values({ system_id: system.id, person_id: String(ownerId) })
      .execute();

    adminActor = {
      kind: "user",
      userId: "u-admin",
      personId: adminId,
      login: "admin.api",
      role: "admin",
      locale: "en",
    };
    employeeActor = {
      kind: "user",
      userId: "u-emp",
      personId: empId,
      login: "emp.api",
      role: "user",
      locale: "en",
    };
    ownerActor = {
      kind: "user",
      userId: "u-owner",
      personId: ownerId,
      login: "owner.api",
      role: "user",
      locale: "en",
    };

    const ent = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "devs",
        name: "Devs",
        external_ref: { object: "/devs" },
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("access_grant")
      .values({
        person_id: String(empId),
        entitlement_id: ent.id,
        origin: "import",
        status: "active",
        valid_from: new Date("2026-11-20T10:00:00.000Z"),
        expires_at: null,
      })
      .execute();

    app = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db,
      clock,
      resolveActor: async () => currentActor,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop();
    await testDb?.stop();
  }, 60_000);

  it("returns 401 unauthenticated, 403 for employee and owner, and 200 JSON/CSV for admin", async () => {
    currentActor = null;
    const unauthRes = await app.handle(new Request("http://localhost/api/metrics/report"));
    expect(unauthRes.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await unauthRes.json()).code).toBe("unauthenticated");

    currentActor = employeeActor;
    const empRes = await app.handle(new Request("http://localhost/api/metrics/report"));
    expect(empRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await empRes.json()).code).toBe("forbidden");

    currentActor = ownerActor;
    const ownerRes = await app.handle(new Request("http://localhost/api/metrics/report"));
    expect(ownerRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await ownerRes.json()).code).toBe("forbidden");

    currentActor = adminActor;
    const jsonRes = await app.handle(
      new Request(
        "http://localhost/api/metrics/report?from=2026-11-01&to=2026-11-30&format=json&baseline.manualStepsPerRequest=3",
      ),
    );
    expect(jsonRes.status).toBe(200);
    const jsonBody = metricsReportResponseSchema.parse(await jsonRes.json());
    expect(jsonBody.activeGrants).toEqual({ total: 1, withExpiry: 0, perpetual: 1 });
    expect(jsonBody.approverCoverage).toEqual({
      requestTotal: 0,
      requestWithApprover: 0,
      importedTotal: 1,
    });
    expect(jsonBody.baseline).toEqual({ manualStepsPerRequest: 3 });

    const csvRes = await app.handle(
      new Request(
        "http://localhost/api/metrics/report?from=2026-11-01&to=2026-11-30&format=csv&baseline.manualStepsPerRequest=3",
      ),
    );
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    const csvText = await csvRes.text();
    expect(csvText.startsWith("metric,before,after\n")).toBe(true);
    expect(csvText).toContain("activeGrants.total,,1\n");
    expect(csvText).toContain("approverCoverage.importedTotal,,1\n");
    expect(csvText).toContain("manualStepsPerRequest,3,0\n");

    const badBaselineRes = await app.handle(
      new Request(
        "http://localhost/api/metrics/report?baseline.manualStepsPerRequest=not-a-number",
      ),
    );
    expect(badBaselineRes.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await badBaselineRes.json()).code).toBe("validation");

    const whitespaceBaselineRes = await app.handle(
      new Request(
        "http://localhost/api/metrics/report?from=2026-11-01&to=2026-11-30&baseline.manualStepsPerRequest=%20",
      ),
    );
    expect(whitespaceBaselineRes.status).toBe(200);
    const whitespaceBaselineBody = metricsReportResponseSchema.parse(
      await whitespaceBaselineRes.json(),
    );
    expect(whitespaceBaselineBody.baseline).toBeUndefined();
  });
});
