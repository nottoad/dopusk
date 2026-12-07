import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, getConfigSecretValues, loadConfig } from "@dopusk/config";
import type { ExternalObject } from "@dopusk/connector-kit";
import {
  errorEnvelopeSchema,
  type ImportMemberOrphan,
  importMembersApplyResponseSchema,
  importMembersPreviewResponseSchema,
} from "@dopusk/contract";
import {
  type Actor,
  applySystemSnapshot,
  evaluateOidcSignIn,
  resolvePersonForNewAuthUser,
  runSystemReconcile,
} from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createCatalogImportMembersHandlers } from "../src/catalog-import/members";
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
  DOPUSK_AUTH_SECRET: "api-members-import-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-members-import-oidc-secret-value",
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
      import:
        excludeAccounts:
          - svc-connector
    secrets:
      clientSecretEnv: KC_MEMBERS_IMPORT_TEST_SECRET
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GL_MEMBERS_IMPORT_TEST_SECRET
    reconcileCeiling: observe
notify:
  channels: []
`;

const TEAM_SIZE = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const IMPORTED_GROUPS = [
  "/import/team",
  "/import/ops",
  "/import/release",
  "/import/orphans",
  "/import/empty",
];

interface SeedAccount {
  id: string;
  login: string;
  email?: string;
  enabled?: boolean;
}

const MEMBERS: SeedAccount[] = Array.from({ length: TEAM_SIZE }, (_, index) => {
  const number = String(index + 1).padStart(2, "0");
  return {
    id: `import-user-${number}`,
    login: `import.user${number}`,
    email: `import.user${number}@example.com`,
  };
});
const DISABLED: SeedAccount = {
  id: "import-user-disabled",
  login: "import.disabled",
  email: "import.disabled@example.com",
  enabled: false,
};
const NO_EMAIL: SeedAccount = { id: "import-user-noemail", login: "import.noemail" };
const EXCLUDED: SeedAccount = { id: "svc-connector", login: "svc-connector" };
const ACCOUNTS: SeedAccount[] = [...MEMBERS, DISABLED, NO_EMAIL, EXCLUDED];

const memberOf = (account: SeedAccount) => ({
  account: { externalId: account.id, login: account.login },
  attrs: {},
});

describe("Catalog member import HTTP API (/api/admin/catalog/import/members/*)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let app: ApiApp;
  let config: AppConfig;
  const clock = new ManualClock("2026-10-01T10:00:00.000Z");

  let keycloakSystemId: string;
  let actors: Record<string, Actor>;
  let latePersonId: string;
  const ids: Record<string, number> = {};
  const idOf = (key: string): number => {
    const id = ids[key];
    if (id === undefined) throw new Error(`missing id of "${key}"`);
    return id;
  };

  const resolveActor = async (request: Request): Promise<Actor | null> =>
    actors[request.headers.get("x-test-actor") ?? ""] ?? null;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    // Loaded in profile: "api" with no connector secret env vars set.
    config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
    await syncTargetSystems(db, config.systems);
    const systemId = async (code: string) =>
      (
        await db
          .selectFrom("target_system")
          .select("id")
          .where("code", "=", code)
          .executeTakeFirstOrThrow()
      ).id;
    keycloakSystemId = await systemId("keycloak");
    const gitlabSystemId = await systemId("gitlab");

    const insertPerson = (login: string, fullName: string, email: string) =>
      db
        .insertInto("person")
        .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
        .returning("id")
        .executeTakeFirstOrThrow();

    const admin = await insertPerson("import.admin", "Import Admin", "import.admin@example.com");
    const owner = await insertPerson("import.owner", "Import Owner", "import.owner@example.com");
    const user = await insertPerson("import.user", "Import User", "import.user@example.com");
    const actor = (role: "admin" | "user", login: string, personId: string): Actor => ({
      kind: "user",
      userId: `import-${role}`,
      personId: Number(personId),
      login,
      role,
      locale: "en",
    });
    actors = {
      admin: actor("admin", "import.admin", admin.id),
      owner: actor("user", "import.owner", owner.id),
      user: actor("user", "import.user", user.id),
    };

    const insertAccess = async (
      systemId: string,
      key: string,
      object: string,
      extra: {
        approval_class?: "privileged";
        term_policy?: "fixed";
        default_term_days?: number;
        max_term_days?: number;
      } = {},
    ) => {
      ids[key] = Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: systemId,
              code: `import-${key}`,
              name: `Import ${key}`,
              external_ref: JSON.stringify({ object }),
              reconcile_mode: "off",
              ...extra,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    };
    await insertAccess(keycloakSystemId, "team", "/import/team");
    await insertAccess(keycloakSystemId, "ops", "/import/ops", { approval_class: "privileged" });
    await insertAccess(keycloakSystemId, "release", "/import/release", {
      term_policy: "fixed",
      default_term_days: 7,
      max_term_days: 14,
    });
    await insertAccess(keycloakSystemId, "orphans", "/import/orphans");
    await insertAccess(keycloakSystemId, "empty", "/import/empty");
    await insertAccess(gitlabSystemId, "gitlab", "project:demo");

    // An idle boss and no connector secrets: the import only reads the snapshot and writes the DB.
    app = createTestApp({
      boss: createIdleBoss(),
      config,
      db,
      clock,
      resolveActor,
      handlers: createCatalogImportMembersHandlers({
        db,
        config,
        clock,
        resolveRequestActor: resolveActor,
        secretValues: getConfigSecretValues(config),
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

  async function callText(
    method: string,
    path: string,
    actor: string | undefined,
    body: unknown,
  ): Promise<{ status: number; contentType: string | null; text: string }> {
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json", "x-test-actor": actor ?? "" },
        body: JSON.stringify(body),
      }),
    );
    return {
      status: res.status,
      contentType: res.headers.get("content-type"),
      text: await res.text(),
    };
  }

  // Repeated `entitlement` parameters, as Eden sends an array.
  const previewPath = (...keys: string[]): string => {
    const query = new URLSearchParams();
    for (const key of keys) {
      query.append("entitlement", String(idOf(key)));
    }
    return `/api/admin/catalog/import/members/preview?${query.toString()}`;
  };
  const applyBody = (...keys: string[]) => ({ entitlementIds: keys.map(idOf) });

  async function seedSnapshot(): Promise<void> {
    const objects: ExternalObject[] = [
      ...IMPORTED_GROUPS.map((path) => ({
        kind: "group" as const,
        externalId: path,
        name: path,
        attrs: {},
      })),
      ...ACCOUNTS.map((account) => ({
        kind: "account" as const,
        externalId: account.id,
        name: account.login,
        attrs: {
          login: account.login,
          enabled: account.enabled ?? true,
          emailVerified: true,
          ...(account.email !== undefined ? { email: account.email } : {}),
        },
      })),
    ];
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects,
      membersByGroup: new Map([
        ["/import/team", MEMBERS.map(memberOf)],
        ["/import/ops", MEMBERS.slice(0, 3).map(memberOf)],
        ["/import/release", MEMBERS.slice(3, 5).map(memberOf)],
        ["/import/orphans", [DISABLED, NO_EMAIL, EXCLUDED].map(memberOf)],
      ]),
      clock,
    });
    // Appeared after the snapshot: linked by email during the import instead of a second person.
    const late = MEMBERS[39];
    if (!late?.email) throw new Error("expected a member with an email");
    latePersonId = (
      await db
        .insertInto("person")
        .values({
          login: "import.late",
          full_name: "Import Late",
          email: late.email,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  const loadGrants = () =>
    db
      .selectFrom("access_grant")
      .select([
        "id",
        "person_id",
        "entitlement_id",
        "request_item_id",
        "origin",
        "status",
        "valid_from",
        "expires_at",
      ])
      .orderBy("id", "asc")
      .execute();

  async function countPersons(): Promise<number> {
    const row = await db
      .selectFrom("person")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  const loadAccesses = () =>
    db
      .selectFrom("entitlement")
      .select(["id", "reconcile_mode", "revision"])
      .where("system_id", "=", keycloakSystemId)
      .orderBy("id", "asc")
      .execute();

  const ORPHANS = (): ImportMemberOrphan[] => [
    {
      entitlementId: idOf("orphans"),
      externalId: DISABLED.id,
      login: DISABLED.login,
      reason: "disabled",
    },
    {
      entitlementId: idOf("orphans"),
      externalId: NO_EMAIL.id,
      login: NO_EMAIL.login,
      reason: "no_email",
    },
  ];
  const ALL = ["team", "ops", "release", "orphans", "empty"] as const;

  it("requires an admin and access items of one system", async () => {
    for (const [method, path, body] of [
      ["GET", previewPath("team"), undefined],
      ["POST", "/api/admin/catalog/import/members/apply", applyBody("team")],
    ] as const) {
      const unauthenticated = await call(method, path, undefined, body);
      expect(unauthenticated.status).toBe(401);
      expect(errorEnvelopeSchema.parse(unauthenticated.body).code).toBe("unauthenticated");
      for (const actorKey of ["user", "owner"] as const) {
        const forbidden = await call(method, path, actorKey, body);
        expect(forbidden.status).toBe(403);
        expect(errorEnvelopeSchema.parse(forbidden.body).code).toBe("forbidden");
      }
    }

    const unknown = await call("POST", "/api/admin/catalog/import/members/apply", "admin", {
      entitlementIds: [idOf("team"), 999_999],
    });
    expect(unknown.status).toBe(404);
    expect(errorEnvelopeSchema.parse(unknown.body).code).toBe("not_found");

    const mixed = await call(
      "POST",
      "/api/admin/catalog/import/members/apply",
      "admin",
      applyBody("team", "gitlab"),
    );
    expect(mixed.status).toBe(422);
    expect(errorEnvelopeSchema.parse(mixed.body).code).toBe("validation");

    expect(config.secrets.connectors).toEqual({});
  });

  it("flags a missing snapshot instead of importing", async () => {
    const preview = await call("GET", previewPath("team"), "admin");
    expect(preview.status).toBe(200);
    expect(importMembersPreviewResponseSchema.parse(preview.body)).toEqual({
      snapshotAt: null,
      snapshotMissing: true,
      grants: [],
      orphans: [],
      termRange: { perpetualCount: 0 },
    });

    const apply = await call(
      "POST",
      "/api/admin/catalog/import/members/apply",
      "admin",
      applyBody("team"),
    );
    expect(apply.status).toBe(409);
    expect(errorEnvelopeSchema.parse(apply.body).code).toBe("conflict");
    expect(await loadGrants()).toHaveLength(0);
  });

  it("previews grant counts, durations and orphans from the snapshot without writing", async () => {
    await seedSnapshot();
    const personsBefore = await countPersons();

    const res = await call("GET", previewPath(...ALL), "admin");
    expect(res.status).toBe(200);
    expect(importMembersPreviewResponseSchema.parse(res.body)).toEqual({
      snapshotAt: "2026-10-01T10:00:00.000Z",
      snapshotMissing: false,
      grants: [
        {
          entitlementId: idOf("team"),
          entitlementName: "Import team",
          count: TEAM_SIZE,
          perpetual: true,
        },
        {
          entitlementId: idOf("ops"),
          entitlementName: "Import ops",
          count: 3,
          perpetual: false,
          defaultDays: 30,
        },
        {
          entitlementId: idOf("release"),
          entitlementName: "Import release",
          count: 2,
          perpetual: false,
          defaultDays: 7,
        },
        {
          entitlementId: idOf("orphans"),
          entitlementName: "Import orphans",
          count: 0,
          perpetual: true,
        },
        {
          entitlementId: idOf("empty"),
          entitlementName: "Import empty",
          count: 0,
          perpetual: true,
        },
      ],
      orphans: ORPHANS(),
      // One member is matched to an existing person by email.
      newPeople: TEAM_SIZE - 1,
      termRange: { perpetualCount: 3, minDays: 7, maxDays: 30 },
    });

    // A single value is accepted as well as a repeated parameter.
    const single = await call(
      "GET",
      `/api/admin/catalog/import/members/preview?entitlement=${idOf("release")}`,
      "admin",
    );
    expect(single.status).toBe(200);
    expect(importMembersPreviewResponseSchema.parse(single.body).grants).toEqual([
      {
        entitlementId: idOf("release"),
        entitlementName: "Import release",
        count: 2,
        perpetual: false,
        defaultDays: 7,
      },
    ]);

    expect(await countPersons()).toBe(personsBefore);
    expect(await loadGrants()).toHaveLength(0);
    for (const access of await loadAccesses()) {
      expect(access).toMatchObject({ reconcile_mode: "off", revision: 1 });
    }
  });

  it("applies active import grants with the access duration, links people, enqueues nothing and audits", async () => {
    const res = await call(
      "POST",
      "/api/admin/catalog/import/members/apply",
      "admin",
      applyBody(...ALL),
    );
    expect(res.status).toBe(200);
    const report = importMembersApplyResponseSchema.parse(res.body);
    expect(report).toEqual({
      created: TEAM_SIZE + 5,
      skipped: 1,
      byEntitlement: [
        { entitlementId: idOf("team"), created: TEAM_SIZE, skipped: 0 },
        { entitlementId: idOf("ops"), created: 3, skipped: 0 },
        { entitlementId: idOf("release"), created: 2, skipped: 0 },
        { entitlementId: idOf("orphans"), created: 0, skipped: 1 },
        { entitlementId: idOf("empty"), created: 0, skipped: 0 },
      ],
      orphans: ORPHANS(),
      emptyEntitlements: [idOf("empty")],
    });

    const now = clock.now();
    const inDays = (days: number) => new Date(now.getTime() + days * DAY_MS).getTime();
    const grants = await loadGrants();
    expect(grants).toHaveLength(TEAM_SIZE + 5);
    for (const grant of grants) {
      expect(grant).toMatchObject({
        origin: "import",
        status: "active",
        request_item_id: null,
        valid_from: now,
      });
    }
    const expiriesOf = (key: string) =>
      grants
        .filter((grant) => grant.entitlement_id === String(idOf(key)))
        .map((grant) => grant.expires_at?.getTime() ?? null);
    expect(new Set(expiriesOf("team"))).toEqual(new Set([null]));
    expect(new Set(expiriesOf("ops"))).toEqual(new Set([inDays(30)]));
    expect(new Set(expiriesOf("release"))).toEqual(new Set([inDays(7)]));

    // Every grant holder has an external account of the system linked; orphans get no person.
    expect(await countPersons()).toBe(3 + 1 + (TEAM_SIZE - 1));
    const holders = await db
      .selectFrom("access_grant")
      .innerJoin("external_account", "external_account.person_id", "access_grant.person_id")
      .select((eb) => eb.fn.count("access_grant.person_id").distinct().as("n"))
      .where("external_account.system_id", "=", keycloakSystemId)
      .executeTakeFirstOrThrow();
    expect(Number(holders.n)).toBe(TEAM_SIZE);
    const lateAccount = await db
      .selectFrom("external_account")
      .select("person_id")
      .where("external_id", "=", MEMBERS[39]?.id ?? "")
      .executeTakeFirstOrThrow();
    expect(lateAccount.person_id).toBe(latePersonId);

    const [tasks, accesses, events] = await Promise.all([
      db.selectFrom("outbox_task").select("id").execute(),
      loadAccesses(),
      db
        .selectFrom("audit_event")
        .select(["action", "object_type", "object_id", "correlation_id", "details"])
        .orderBy("id", "asc")
        .execute(),
    ]);
    expect(tasks).toHaveLength(0);
    expect(accesses).toEqual(
      ALL.map((key) => ({
        id: String(idOf(key)),
        reconcile_mode: "observe" as const,
        revision: 2,
      })),
    );

    expect(events).toHaveLength(TEAM_SIZE + 5 + ALL.length + 1);
    expect(new Set(events.map((event) => event.correlation_id)).size).toBe(1);
    expect(events.every((event) => event.action === "import.applied")).toBe(true);
    const objectTypes = events.map((event) => event.object_type);
    expect(objectTypes.filter((type) => type === "access_grant")).toHaveLength(TEAM_SIZE + 5);
    expect(objectTypes.filter((type) => type === "entitlement")).toHaveLength(ALL.length);
    const summary = events.find((event) => event.object_type === "target_system");
    expect(summary?.object_id).toBe(keycloakSystemId);
    expect(summary?.details).toEqual({
      created: TEAM_SIZE + 5,
      skipped: 1,
      orphans: 2,
      emptyEntitlements: 1,
      entitlements: ALL.length,
    });
    expect(events.find((event) => event.object_type === "entitlement")?.details).toMatchObject({
      system: "keycloak",
      code: "import-team",
      created: TEAM_SIZE,
      orphans: 0,
      reconcileMode: { before: "off", after: "observe" },
      revision: 2,
    });
    expect(events.find((event) => event.object_type === "access_grant")?.details).toMatchObject({
      system: "keycloak",
      entitlementId: idOf("team"),
      code: "import-team",
      personLogin: "import.user01",
      externalId: "import-user-01",
      expiresAt: null,
      personCreated: true,
    });
  });

  it("re-imports without duplicates and keeps the expiries of imported grants", async () => {
    const grantsBefore = await loadGrants();
    const personsBefore = await countPersons();

    const res = await call(
      "POST",
      "/api/admin/catalog/import/members/apply",
      "admin",
      applyBody(...ALL),
    );
    expect(res.status).toBe(200);
    const report = importMembersApplyResponseSchema.parse(res.body);
    expect(report).toEqual({
      created: 0,
      skipped: TEAM_SIZE + 5 + 1,
      byEntitlement: [
        { entitlementId: idOf("team"), created: 0, skipped: TEAM_SIZE },
        { entitlementId: idOf("ops"), created: 0, skipped: 3 },
        { entitlementId: idOf("release"), created: 0, skipped: 2 },
        { entitlementId: idOf("orphans"), created: 0, skipped: 1 },
        { entitlementId: idOf("empty"), created: 0, skipped: 0 },
      ],
      orphans: ORPHANS(),
      emptyEntitlements: [idOf("empty")],
    });

    // `?format=csv` reports the same per-access rows as the JSON report.
    const csv = await callText(
      "POST",
      "/api/admin/catalog/import/members/apply?format=csv",
      "admin",
      applyBody(...ALL),
    );
    expect(csv.status).toBe(200);
    expect(csv.contentType).toBe("text/csv; charset=utf-8");
    expect(csv.text).toBe(
      [
        "entitlementId,created,skipped",
        ...report.byEntitlement.map((row) => `${row.entitlementId},${row.created},${row.skipped}`),
        "",
      ].join("\n"),
    );

    expect(await loadGrants()).toEqual(grantsBefore);
    expect(await countPersons()).toBe(personsBefore);
    expect(await loadAccesses()).toEqual(
      ALL.map((key) => ({
        id: String(idOf(key)),
        reconcile_mode: "observe" as const,
        revision: 2,
      })),
    );
  });

  it("leaves no drift for imported access on the first reconciliation run", async () => {
    const run = await runSystemReconcile(db, keycloakSystemId, { clock, ceiling: "observe" });
    expect(run).toMatchObject({
      status: "done",
      entitlementsChecked: ALL.length,
      missingFound: 0,
      // Members without a person (orphans and excluded accounts) stay visible as extra access.
      extraFound: 3,
    });
    const drift = await db
      .selectFrom("drift_event")
      .select(["entitlement_id", "kind"])
      .where("resolved_at", "is", null)
      .execute();
    expect(drift).toHaveLength(3);
    expect(
      drift.every((row) => row.entitlement_id === String(idOf("orphans")) && row.kind === "extra"),
    ).toBe(true);
  });

  it("matches an imported person at OIDC sign-in by the external account instead of a second record", async () => {
    const firstId = MEMBERS[0]?.id;
    const firstEmail = MEMBERS[0]?.email;
    const firstLogin = MEMBERS[0]?.login;
    if (!firstId || !firstEmail || !firstLogin) throw new Error("expected a member with an email");
    const decision = await evaluateOidcSignIn(db, {
      action: "create-user",
      sub: firstId,
      email: firstEmail,
      emailVerified: true,
      identitySystem: "keycloak",
      clock,
    });
    if (!decision.allowed) {
      throw new Error(`expected sign-in to be allowed, got ${decision.reason}`);
    }
    expect(decision.matchedStep).toBe("external_account");
    // A new auth user resolves to the same person; no second record is created.
    const personsBefore = await countPersons();
    const resolvedPersonId = await resolvePersonForNewAuthUser(db, {
      sub: firstId,
      email: firstEmail,
      emailVerified: true,
      identitySystem: "keycloak",
    });
    expect(decision.personId).toBe(resolvedPersonId);
    expect(await countPersons()).toBe(personsBefore);
    const person = await db
      .selectFrom("person")
      .select(["id", "login", "email"])
      .where("id", "=", resolvedPersonId)
      .executeTakeFirstOrThrow();
    expect(person).toMatchObject({ login: firstLogin, email: firstEmail });
    const holders = await db
      .selectFrom("access_grant")
      .select("id")
      .where("entitlement_id", "=", String(idOf("team")))
      .where("person_id", "=", person.id)
      .execute();
    expect(holders).toHaveLength(1);
  });

  it("holds back a possible duplicate until the request confirms a separate person", async () => {
    const { id: gitlabSystemId } = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    const account = { id: "gl-dup", login: "import.user", email: "other.address@example.com" };
    await applySystemSnapshot(db, {
      systemId: gitlabSystemId,
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: "project:demo", name: "Demo", attrs: {} },
        {
          kind: "account",
          externalId: account.id,
          name: account.login,
          attrs: { login: account.login, email: account.email, enabled: true },
        },
      ],
      membersByGroup: new Map([["project:demo", [memberOf(account)]]]),
      clock,
    });
    const candidate = await db
      .selectFrom("person")
      .select("id")
      .where("login", "=", account.login)
      .executeTakeFirstOrThrow();
    const orphans = [
      {
        entitlementId: idOf("gitlab"),
        externalId: account.id,
        login: account.login,
        reason: "possible_duplicate",
        candidate: { id: Number(candidate.id), login: account.login, fullName: "Import User" },
      },
    ];
    const personsBefore = await countPersons();
    const applyPath = "/api/admin/catalog/import/members/apply";

    const preview = await call("GET", previewPath("gitlab"), "admin");
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      grants: [{ entitlementId: idOf("gitlab"), count: 0, possibleDuplicates: 1 }],
      orphans,
    });

    const held = await call("POST", applyPath, "admin", applyBody("gitlab"));
    expect(held.status).toBe(200);
    expect(importMembersApplyResponseSchema.parse(held.body)).toMatchObject({
      created: 0,
      orphans,
    });
    expect(await countPersons()).toBe(personsBefore);

    const confirmed = await call("POST", applyPath, "admin", {
      ...applyBody("gitlab"),
      createPossibleDuplicates: true,
    });
    expect(confirmed.status).toBe(200);
    expect(importMembersApplyResponseSchema.parse(confirmed.body)).toMatchObject({
      created: 1,
      orphans: [],
    });
    expect(await countPersons()).toBe(personsBefore + 1);
  });
});

describe("Catalog member import HTTP API: email-matched person with open grant", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let app: ApiApp;
  const clock = new ManualClock("2026-10-01T10:00:00.000Z");

  let keycloakSystemId: string;
  let adminActor: Actor;
  let bobId: string;
  let pregrantedId: number;
  let freshId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    const config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
    await syncTargetSystems(db, config.systems);
    keycloakSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const admin = await db
      .insertInto("person")
      .values({
        login: "import.admin",
        full_name: "Import Admin",
        email: "import.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminActor = {
      kind: "user",
      userId: "import-admin",
      personId: Number(admin.id),
      login: "import.admin",
      role: "admin",
      locale: "en",
    };

    const insertAccess = async (code: string, object: string) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: keycloakSystemId,
              code,
              name: code,
              external_ref: JSON.stringify({ object }),
              reconcile_mode: "off",
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    pregrantedId = await insertAccess("import-pregranted", "/import/pregranted");
    freshId = await insertAccess("import-fresh", "/import/fresh");

    const bobAccount = { id: "kc-bob", login: "bob", email: "bob@example.com" };
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: "/import/pregranted", name: "Pregranted", attrs: {} },
        { kind: "group", externalId: "/import/fresh", name: "Fresh", attrs: {} },
        {
          kind: "account",
          externalId: bobAccount.id,
          name: bobAccount.login,
          attrs: {
            login: bobAccount.login,
            email: bobAccount.email,
            emailVerified: true,
            enabled: true,
          },
        },
      ],
      membersByGroup: new Map([
        ["/import/pregranted", [memberOf(bobAccount)]],
        ["/import/fresh", [memberOf(bobAccount)]],
      ]),
      clock,
    });

    bobId = (
      await db
        .insertInto("person")
        .values({
          login: "bob",
          full_name: "Bob Example",
          email: bobAccount.email,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("access_grant")
      .values({
        person_id: bobId,
        entitlement_id: String(pregrantedId),
        request_item_id: null,
        origin: "bootstrap",
        status: "active",
        valid_from: clock.now(),
        expires_at: null,
      })
      .execute();

    const resolveActor = async (request: Request): Promise<Actor | null> =>
      request.headers.get("x-test-actor") === "admin" ? adminActor : null;
    app = createTestApp({
      boss: createIdleBoss(),
      config,
      db,
      clock,
      resolveActor,
      handlers: createCatalogImportMembersHandlers({
        db,
        config,
        clock,
        resolveRequestActor: resolveActor,
        secretValues: getConfigSecretValues(config),
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("skips open grants of email-matched people in preview and apply, links the account and leaves no drift", async () => {
    const query = new URLSearchParams();
    query.append("entitlement", String(pregrantedId));
    query.append("entitlement", String(freshId));

    const previewRes = await app.handle(
      new Request(`http://localhost/api/admin/catalog/import/members/preview?${query.toString()}`, {
        method: "GET",
        headers: { "x-test-actor": "admin" },
      }),
    );
    expect(previewRes.status).toBe(200);
    expect(importMembersPreviewResponseSchema.parse(await previewRes.json())).toEqual({
      snapshotAt: "2026-10-01T10:00:00.000Z",
      snapshotMissing: false,
      grants: [
        {
          entitlementId: pregrantedId,
          entitlementName: "import-pregranted",
          count: 0,
          perpetual: true,
        },
        {
          entitlementId: freshId,
          entitlementName: "import-fresh",
          count: 1,
          perpetual: true,
        },
      ],
      orphans: [],
      termRange: { perpetualCount: 2 },
    });

    const applyRes = await app.handle(
      new Request("http://localhost/api/admin/catalog/import/members/apply", {
        method: "POST",
        headers: { "x-test-actor": "admin", "content-type": "application/json" },
        body: JSON.stringify({ entitlementIds: [pregrantedId, freshId] }),
      }),
    );
    expect(applyRes.status).toBe(200);
    expect(importMembersApplyResponseSchema.parse(await applyRes.json())).toEqual({
      created: 1,
      skipped: 1,
      byEntitlement: [
        { entitlementId: pregrantedId, created: 0, skipped: 1 },
        { entitlementId: freshId, created: 1, skipped: 0 },
      ],
      orphans: [],
      emptyEntitlements: [],
    });

    const account = await db
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", keycloakSystemId)
      .where("external_id", "=", "kc-bob")
      .executeTakeFirstOrThrow();
    expect(account.person_id).toBe(bobId);

    const grants = await db
      .selectFrom("access_grant")
      .select(["entitlement_id", "origin", "status"])
      .where("person_id", "=", bobId)
      .orderBy("entitlement_id", "asc")
      .execute();
    expect(grants).toEqual([
      { entitlement_id: String(pregrantedId), origin: "bootstrap", status: "active" },
      { entitlement_id: String(freshId), origin: "import", status: "active" },
    ]);

    const run = await runSystemReconcile(db, keycloakSystemId, { clock, ceiling: "observe" });
    expect(run).toMatchObject({
      status: "done",
      entitlementsChecked: 2,
      missingFound: 0,
      extraFound: 0,
    });
    const drift = await db
      .selectFrom("drift_event")
      .select("id")
      .where("resolved_at", "is", null)
      .execute();
    expect(drift).toHaveLength(0);
  });
});

describe("Catalog member import HTTP API: GitLab access level filtering", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let app: ApiApp;
  const clock = new ManualClock("2026-10-01T10:00:00.000Z");

  let gitlabSystemId: string;
  let adminActor: Actor;
  let gitlabAccessId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    const config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
    await syncTargetSystems(db, config.systems);
    gitlabSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;

    const admin = await db
      .insertInto("person")
      .values({
        login: "gl.import.admin",
        full_name: "GitLab Import Admin",
        email: "gl.import.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminActor = {
      kind: "user",
      userId: "gl-import-admin",
      personId: Number(admin.id),
      login: "gl.import.admin",
      role: "admin",
      locale: "en",
    };

    gitlabAccessId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: gitlabSystemId,
            code: "gitlab-platform-dev",
            name: "GitLab Platform Dev",
            external_ref: JSON.stringify({
              object: "group:eng/platform",
              level: "developer",
              maxLevel: "maintainer",
            }),
            reconcile_mode: "off",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    const accounts = [
      { id: "gl-1", login: "gl.dev", email: "gl.dev@example.com", level: "developer" },
      {
        id: "gl-2",
        login: "gl.maintainer",
        email: "gl.maintainer@example.com",
        level: "maintainer",
      },
      { id: "gl-3", login: "gl.owner", email: "gl.owner@example.com", level: "owner" },
      { id: "gl-4", login: "gl.guest", email: "gl.guest@example.com", level: "guest" },
    ];
    await applySystemSnapshot(db, {
      systemId: gitlabSystemId,
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: "group:eng/platform", name: "Platform", attrs: {} },
        ...accounts.map((account) => ({
          kind: "account" as const,
          externalId: account.id,
          name: account.login,
          attrs: { login: account.login, email: account.email, enabled: true },
        })),
      ],
      membersByGroup: new Map([
        [
          "group:eng/platform",
          accounts.map((account) => ({
            account: { externalId: account.id, login: account.login },
            attrs: { level: account.level },
          })),
        ],
      ]),
      clock,
    });

    const resolveActor = async (request: Request): Promise<Actor | null> =>
      request.headers.get("x-test-actor") === "admin" ? adminActor : null;
    app = createTestApp({
      boss: createIdleBoss(),
      config,
      db,
      clock,
      resolveActor,
      handlers: createCatalogImportMembersHandlers({
        db,
        config,
        clock,
        resolveRequestActor: resolveActor,
        secretValues: getConfigSecretValues(config),
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("imports GitLab levels through the cap without creating missing level drift", async () => {
    const previewRes = await app.handle(
      new Request(
        `http://localhost/api/admin/catalog/import/members/preview?entitlement=${gitlabAccessId}`,
        { method: "GET", headers: { "x-test-actor": "admin" } },
      ),
    );
    expect(previewRes.status).toBe(200);
    const expectedOrphans: ImportMemberOrphan[] = [
      {
        entitlementId: gitlabAccessId,
        externalId: "gl-3",
        login: "gl.owner",
        reason: "level_not_allowed",
      },
    ];
    expect(importMembersPreviewResponseSchema.parse(await previewRes.json())).toEqual({
      snapshotAt: "2026-10-01T10:00:00.000Z",
      snapshotMissing: false,
      grants: [
        {
          entitlementId: gitlabAccessId,
          entitlementName: "GitLab Platform Dev",
          count: 3,
          perpetual: true,
        },
      ],
      orphans: expectedOrphans,
      newPeople: 3,
      termRange: { perpetualCount: 1 },
    });

    const applyRes = await app.handle(
      new Request("http://localhost/api/admin/catalog/import/members/apply", {
        method: "POST",
        headers: { "x-test-actor": "admin", "content-type": "application/json" },
        body: JSON.stringify({ entitlementIds: [gitlabAccessId] }),
      }),
    );
    expect(applyRes.status).toBe(200);
    expect(importMembersApplyResponseSchema.parse(await applyRes.json())).toEqual({
      created: 3,
      skipped: 0,
      byEntitlement: [{ entitlementId: gitlabAccessId, created: 3, skipped: 0 }],
      orphans: expectedOrphans,
      emptyEntitlements: [],
    });

    const grants = await db
      .selectFrom("access_grant")
      .innerJoin("person", "person.id", "access_grant.person_id")
      .select(["person.login", "access_grant.status", "access_grant.level"])
      .orderBy("person.login")
      .where("access_grant.entitlement_id", "=", String(gitlabAccessId))
      .execute();
    expect(grants).toEqual([
      { login: "gl.dev", status: "active", level: "developer" },
      { login: "gl.guest", status: "active", level: "guest" },
      { login: "gl.maintainer", status: "active", level: "maintainer" },
    ]);

    const run = await runSystemReconcile(db, gitlabSystemId, { clock, ceiling: "observe" });
    expect(run).toMatchObject({
      status: "done",
      entitlementsChecked: 1,
      missingFound: 0,
      extraFound: 1,
      enforced: 0,
    });
    const drifts = await db
      .selectFrom("drift_event")
      .select(["kind", "details"])
      .where("resolved_at", "is", null)
      .execute();
    expect(drifts).toEqual([{ kind: "extra", details: { actualLevel: "owner" } }]);
  });
});
