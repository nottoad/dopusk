import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  catalogDetailSchema,
  entitlementHoldersResponseSchema,
  errorEnvelopeSchema,
  grantsMineResponseSchema,
  peopleDuplicatesResponseSchema,
  peopleImportApplyResponseSchema,
  peopleImportPreviewResponseSchema,
  peopleListResponseSchema,
  personCardSchema,
  personDirectoryItemSchema,
  personMergePreviewResponseSchema,
} from "@dopusk/contract";
import { type Actor, AUDIT_ACTION, createOutbox, evaluateOidcSignIn } from "@dopusk/core";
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
import { createPeopleHandlers, createPeopleReadHandlers } from "../src/people";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-people-read-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-people-read-oidc-secret-value",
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
    - id: gitlab
      name: GitLab
      type: oidc
      issuer: https://git.example.com
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: gitlab
    - id: forge
      name: Forge
      type: oidc
      issuer: https://forge.example.com
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: forge
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_PEOPLE_TEST_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      token: GL_PEOPLE_TEST_SECRET
    reconcileCeiling: observe
  - code: forge
    name: Forge
    type: gitlab
    connection:
      baseUrl: https://forge.example.com
    secrets:
      token: FORGE_PEOPLE_TEST_SECRET
    reconcileCeiling: observe
  - code: tracker
    name: Tracker
    type: gitlab
    connection:
      baseUrl: https://tracker.example.com
    secrets:
      token: TRACKER_PEOPLE_TEST_SECRET
    reconcileCeiling: observe
notify:
  channels: []
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("People directory, person cards and access holders API", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-06-25T10:00:00.000Z");

  const people = {} as {
    admin: number;
    sysowner: number;
    entowner: number;
    alice: number;
    bob: number;
    carol: number;
    svc: number;
  };
  const actors: Record<string, Actor> = {};
  const entitlements = {} as {
    kcOps: number;
    kcDev: number;
    glCore: number;
  };
  const grants = {} as {
    aliceKcOps: number;
    aliceGlCore: number;
    aliceRevokedKcDev: number;
    bobGlCore: number;
  };
  const requests = {} as {
    aliceReq: number;
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    const systemId = async (code: string) =>
      (
        await db
          .selectFrom("target_system")
          .select("id")
          .where("code", "=", code)
          .executeTakeFirstOrThrow()
      ).id;
    const kcId = await systemId("keycloak");
    const glId = await systemId("gitlab");

    const insertPerson = async (values: {
      login: string;
      fullName: string;
      email: string | null;
      kind?: "employee" | "guest" | "legacy" | "service";
      status?: "pending" | "active" | "disabled";
      title?: string;
      team?: string;
    }) =>
      Number(
        (
          await db
            .insertInto("person")
            .values({
              login: values.login,
              full_name: values.fullName,
              email: values.email,
              kind: values.kind ?? "employee",
              status: values.status ?? "active",
              title: values.title ?? null,
              team: values.team ?? null,
              ...(values.status === "disabled"
                ? { disabled_at: new Date("2026-06-20T09:00:00.000Z") }
                : {}),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    people.admin = await insertPerson({
      login: "dir.admin",
      fullName: "Admin Petrov",
      email: "admin.petrov@example.com",
      title: "Security Admin",
      team: "Security",
    });
    people.sysowner = await insertPerson({
      login: "dir.sysowner",
      fullName: "System Owner",
      email: "sys.owner@example.com",
      title: "Platform Lead",
      team: "Platform",
    });
    people.entowner = await insertPerson({
      login: "dir.entowner",
      fullName: "Entitlement Owner",
      email: "ent.owner@example.com",
      title: "Repo Maintainer",
      team: "Core",
    });
    people.alice = await insertPerson({
      login: "alice.sokolova",
      fullName: "Alice Sokolova",
      email: "alice.sokolova@example.com",
      title: "Staff Engineer",
      team: "Platform",
    });
    people.bob = await insertPerson({
      login: "bob.contractor",
      fullName: "Bob Miller",
      email: "bob.miller@example.com",
      kind: "guest",
      status: "active",
      title: "Consultant",
      team: "External",
    });
    people.carol = await insertPerson({
      login: "carol.disabled",
      fullName: "Carol Disabled",
      email: "carol.disabled@example.com",
      status: "disabled",
    });
    people.svc = await insertPerson({
      login: "svc-ci",
      fullName: "CI Service Account",
      email: null,
      kind: "service",
      status: "pending",
      team: "Infra",
    });

    for (const [key, login, role] of [
      ["admin", "dir.admin", "admin"],
      ["sysowner", "dir.sysowner", "user"],
      ["entowner", "dir.entowner", "user"],
      ["alice", "alice.sokolova", "user"],
      ["bob", "bob.contractor", "user"],
    ] as const) {
      actors[key] = {
        kind: "user",
        userId: `auth-${key}`,
        personId: people[key] ?? 0,
        login,
        role,
        locale: "en",
      };
    }

    // auth_user rows for admin card view
    await db
      .insertInto("auth_user")
      .values([
        {
          id: "auth-alice",
          name: "Alice Sokolova",
          email: "alice.sokolova@example.com",
          role: "user",
          banned: false,
          person_id: String(people.alice),
          locale: "en",
        },
        {
          id: "auth-carol",
          name: "Carol Disabled",
          email: "carol.disabled@example.com",
          role: "user",
          banned: true,
          ban_reason: "Offboarded",
          person_id: String(people.carol),
          locale: "en",
        },
      ])
      .execute();

    // external_account + snapshot object for Alice
    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcId,
          external_id: "kc-alice-sub",
          login: "alice.sokolova",
          person_id: String(people.alice),
          created_by_dopusk: true,
          created_at: new Date("2026-06-01T08:00:00.000Z"),
        },
        {
          system_id: glId,
          external_id: "gl-alice-42",
          login: "alice.sokolova",
          person_id: String(people.alice),
          created_by_dopusk: false,
          created_at: new Date("2026-06-02T08:00:00.000Z"),
        },
      ])
      .execute();

    await db
      .insertInto("external_object")
      .values({
        system_id: kcId,
        kind: "account",
        parent_external_id: "",
        external_id: "kc-alice-sub",
        name: "Alice Sokolova",
        attrs: JSON.stringify({ email: "alice.kc@example.com" }),
        seen_at: clock.now(),
      })
      .execute();

    const insertEntitlement = async (
      systemIdValue: string,
      code: string,
      name: string,
      object: string,
    ) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: systemIdValue,
              code,
              name,
              external_ref: { object },
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    entitlements.kcOps = await insertEntitlement(kcId, "kc-ops", "KC Operations", "/ops");
    entitlements.kcDev = await insertEntitlement(kcId, "kc-dev", "KC Developers", "/dev");
    entitlements.glCore = await insertEntitlement(glId, "gl-core", "GL Core Repo", "group:core");

    // sysowner owns keycloak system; alice owns kcOps directly too (so alice has both inherited=true and false? Actually sysowner owns keycloak, alice owns glCore directly and kcOps via entitlement_owner)
    await db
      .insertInto("system_owner")
      .values({ system_id: kcId, person_id: String(people.sysowner) })
      .execute();
    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: String(entitlements.glCore), person_id: String(people.entowner) },
        // sysowner is also added directly to kcOps to verify deduplication (the direct row wins)
        { entitlement_id: String(entitlements.kcOps), person_id: String(people.sysowner) },
        { entitlement_id: String(entitlements.kcDev), person_id: String(people.alice) },
      ])
      .execute();

    // Create requests, items, approvals, grants for Alice
    const req1 = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(people.alice),
        beneficiary_id: String(people.alice),
        justification: "Need KC ops",
        status: "completed",
        created_at: new Date("2026-06-10T09:00:00.000Z"),
        closed_at: new Date("2026-06-10T10:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    requests.aliceReq = Number(req1.id);

    const item1 = await db
      .insertInto("request_item")
      .values({
        request_id: req1.id,
        entitlement_id: String(entitlements.kcOps),
        kind: "grant",
        status: "provisioned",
        requested_until: new Date("2026-09-10T00:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("approval")
      .values({
        request_item_id: item1.id,
        step: 1,
        approver_id: String(people.sysowner),
        decision: "approved",
        decided_at: new Date("2026-06-10T09:30:00.000Z"),
      })
      .execute();

    grants.aliceKcOps = Number(
      (
        await db
          .insertInto("access_grant")
          .values({
            person_id: String(people.alice),
            entitlement_id: String(entitlements.kcOps),
            request_item_id: item1.id,
            origin: "request",
            status: "active",
            valid_from: new Date("2026-06-10T10:00:00.000Z"),
            expires_at: new Date("2026-09-10T00:00:00.000Z"),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    // Extension request on aliceKcOps
    const extReq = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(people.alice),
        beneficiary_id: String(people.alice),
        justification: "Extend KC ops",
        status: "pending",
        created_at: new Date("2026-06-15T12:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("request_item")
      .values({
        request_id: extReq.id,
        entitlement_id: String(entitlements.kcOps),
        kind: "extension",
        grant_id: String(grants.aliceKcOps),
        status: "pending",
        requested_until: new Date("2026-12-10T00:00:00.000Z"),
      })
      .execute();

    // Active imported grant for Alice on glCore (perpetual)
    grants.aliceGlCore = Number(
      (
        await db
          .insertInto("access_grant")
          .values({
            person_id: String(people.alice),
            entitlement_id: String(entitlements.glCore),
            origin: "import",
            status: "active",
            valid_from: new Date("2026-06-05T08:00:00.000Z"),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    // Revoked grant for Alice on kcDev (should NOT appear in active grants or holders, SHOULD appear in history)
    grants.aliceRevokedKcDev = Number(
      (
        await db
          .insertInto("access_grant")
          .values({
            person_id: String(people.alice),
            entitlement_id: String(entitlements.kcDev),
            origin: "bootstrap",
            status: "revoked",
            valid_from: new Date("2026-06-01T08:00:00.000Z"),
            revoked_at: new Date("2026-06-12T15:00:00.000Z"),
            revoke_reason: "given_up",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    // Bob also holds glCore so holders pagination/list has multiple holders
    grants.bobGlCore = Number(
      (
        await db
          .insertInto("access_grant")
          .values({
            person_id: String(people.bob),
            entitlement_id: String(entitlements.glCore),
            origin: "import",
            status: "active",
            valid_from: new Date("2026-06-06T08:00:00.000Z"),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    const resolveActor = async (request: Request) =>
      actors[request.headers.get("x-test-actor") ?? ""] ?? null;

    boss = createApiBoss(testDb.appUrl);
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor,
      handlers: {
        ...createPeopleReadHandlers({
          db,
          clock,
          resolveRequestActor: resolveActor,
        }),
        ...createPeopleHandlers({
          db,
          config,
          clock,
          outbox: createOutbox({ boss }),
          resolveRequestActor: resolveActor,
        }),
      },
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
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: unknown }> {
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          ...(actor ? { "x-test-actor": actor } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function setVisibility(opts: {
    accessVisibility?: "all" | "owners_admins" | "admins";
    requestVisibility?: "all" | "participants";
  }) {
    const current = await call("GET", "/api/admin/settings", "admin");
    expect(current.status).toBe(200);
    const updated = await call("PUT", "/api/admin/settings", "admin", {
      settings: opts,
      revision: (current.body as { revision: number }).revision,
    });
    expect(updated.status).toBe(200);
  }

  it("imports an unverified identity account through the API and accepts its sign-in", async () => {
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({
        system_id: system.id,
        external_id: "api-people-import-sub",
        login: "api-people-import",
      })
      .execute();
    await db
      .insertInto("external_object")
      .values({
        system_id: system.id,
        kind: "account",
        external_id: "api-people-import-sub",
        name: "api-people-import",
        attrs: JSON.stringify({ login: "api-people-import", enabled: true, emailVerified: false }),
      })
      .execute();
    const preview = await call("GET", "/api/admin/people/import/preview?system=keycloak", "admin");
    expect(preview.status).toBe(200);
    expect(peopleImportPreviewResponseSchema.parse(preview.body).candidates).toContainEqual(
      expect.objectContaining({ externalId: "api-people-import-sub", state: "create" }),
    );
    const apply = await call("POST", "/api/admin/people/import/apply", "admin", {
      system: "keycloak",
      externalIds: ["api-people-import-sub"],
    });
    expect(apply.status).toBe(200);
    expect(peopleImportApplyResponseSchema.parse(apply.body)).toEqual({
      created: 1,
      linked: 0,
      skipped: [],
    });
    const person = await db
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", system.id)
      .where("external_id", "=", "api-people-import-sub")
      .executeTakeFirstOrThrow();
    if (!person.person_id) throw new Error("Imported account is not linked");
    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "api-people-import-sub",
        email: "unverified@example.com",
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({ allowed: true, matchedStep: "external_account", personId: person.person_id });
    await db
      .deleteFrom("external_object")
      .where("system_id", "=", system.id)
      .where("external_id", "=", "api-people-import-sub")
      .execute();
    await db
      .deleteFrom("external_account")
      .where("system_id", "=", system.id)
      .where("external_id", "=", "api-people-import-sub")
      .execute();
    if (person.person_id)
      await db.deleteFrom("person").where("id", "=", person.person_id).execute();
  });

  it("imports another sign-in provider through the API and accepts its account", async () => {
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    const ids = ["api-gitlab-linked", "api-gitlab-created"];
    try {
      for (const id of ids) {
        await db
          .insertInto("external_account")
          .values({ system_id: system.id, external_id: id, login: id })
          .execute();
        await db
          .insertInto("external_object")
          .values({
            system_id: system.id,
            kind: "account",
            external_id: id,
            name: id,
            attrs: JSON.stringify({ login: id, email: `${id}@example.com`, enabled: true }),
          })
          .execute();
      }
      const existing = await db
        .insertInto("person")
        .values({
          login: "api-gitlab-person",
          full_name: "GitLab person",
          email: "api-gitlab-linked@example.com",
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const preview = await call("GET", "/api/admin/people/import/preview?system=gitlab", "admin");
      expect(preview.status).toBe(200);
      expect(peopleImportPreviewResponseSchema.parse(preview.body).candidates).toContainEqual(
        expect.objectContaining({
          externalId: ids[0],
          state: "link",
          person: expect.objectContaining({ id: Number(existing.id) }),
        }),
      );
      const apply = await call("POST", "/api/admin/people/import/apply", "admin", {
        system: "gitlab",
        externalIds: ids,
      });
      expect(apply.status).toBe(200);
      expect(peopleImportApplyResponseSchema.parse(apply.body)).toEqual({
        created: 1,
        linked: 1,
        skipped: [],
      });
      const created = await db
        .selectFrom("external_account")
        .select("person_id")
        .where("system_id", "=", system.id)
        .where("external_id", "=", "api-gitlab-created")
        .executeTakeFirstOrThrow();
      if (!created.person_id) throw new Error("Imported account is not linked");
      expect(
        await evaluateOidcSignIn(db, {
          action: "create-user",
          sub: "api-gitlab-created",
          email: "api-gitlab-created@example.com",
          emailVerified: false,
          identitySystem: "gitlab",
          clock,
        }),
      ).toEqual({ allowed: true, matchedStep: "external_account", personId: created.person_id });
    } finally {
      await db
        .deleteFrom("external_object")
        .where("system_id", "=", system.id)
        .where("external_id", "in", ids)
        .execute();
      await db
        .deleteFrom("external_account")
        .where("system_id", "=", system.id)
        .where("external_id", "in", ids)
        .execute();
      await db
        .deleteFrom("person")
        .where("login", "in", ["api-gitlab-person", ...ids])
        .execute();
    }
  });

  it("rejects unauthenticated requests across all people endpoints", async () => {
    for (const [method, path] of [
      ["GET", "/api/people"],
      ["GET", `/api/people/${people.alice}`],
      ["GET", `/api/entitlements/${entitlements.kcOps}/holders`],
      ["PATCH", `/api/admin/people/${people.alice}`],
    ] as const) {
      const res = await call(method, path);
      expect(res.status).toBe(401);
      expect(errorEnvelopeSchema.parse(res.body).code).toBe("unauthenticated");
    }
  });

  it("searches and filters people directory with admin-only email and cursor pagination", async () => {
    // Regular user searches by part of fullName
    const byName = peopleListResponseSchema.parse(
      (await call("GET", "/api/people?q=sokol", "bob")).body,
    );
    expect(byName.items).toHaveLength(1);
    expect(byName.items[0]).toEqual({
      id: people.alice,
      login: "alice.sokolova",
      fullName: "Alice Sokolova",
      kind: "employee",
      status: "active",
      title: "Staff Engineer",
      team: "Platform",
    });
    expect(byName.items[0]).not.toHaveProperty("email");

    // Non-admin cannot search by email via q= or filter by email=
    const searchByEmailAsUser = peopleListResponseSchema.parse(
      (await call("GET", "/api/people?q=alice.sokolova@example.com", "bob")).body,
    );
    expect(searchByEmailAsUser.items).toHaveLength(0);

    const filterEmailAsUser = await call(
      "GET",
      "/api/people?email=alice.sokolova@example.com",
      "bob",
    );
    expect(filterEmailAsUser.status).toBe(403);
    expect(errorEnvelopeSchema.parse(filterEmailAsUser.body)).toMatchObject({
      code: "forbidden",
      details: { reason: "visibility" },
    });

    // Admin sees emails and can search/filter by email
    const byEmailAdmin = peopleListResponseSchema.parse(
      (await call("GET", "/api/people?email=ALICE.SOKOLOVA@example.com", "admin")).body,
    );
    expect(byEmailAdmin.items).toHaveLength(1);
    expect(byEmailAdmin.items[0]?.email).toBe("alice.sokolova@example.com");

    // Filter by status & kind
    const guests = peopleListResponseSchema.parse(
      (await call("GET", "/api/people?kind=guest&status=active", "bob")).body,
    );
    expect(guests.items.map((p) => p.login)).toEqual(["bob.contractor"]);

    // Cursor pagination covers every person without duplicates or skips
    const logins: string[] = [];
    let cursor: string | null = null;
    do {
      const page = peopleListResponseSchema.parse(
        (
          await call(
            "GET",
            `/api/people?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
            "bob",
          )
        ).body,
      );
      logins.push(...page.items.map((p) => p.login));
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(logins).toHaveLength(7);
    expect(new Set(logins).size).toBe(7);

    // Invalid cursor yields 422 validation
    const invalidCursor = await call("GET", "/api/people?cursor=bad-cursor", "bob");
    expect(invalidCursor.status).toBe(422);
  });

  it("enforces independent accessVisibility and requestVisibility on person cards and self always sees own", async () => {
    await setVisibility({ accessVisibility: "all", requestVisibility: "all" });

    // Default settings: regular user sees Alice's active grants & history, no admin fields
    const aliceAsBobDefault = personCardSchema.parse(
      (await call("GET", `/api/people/${people.alice}`, "bob")).body,
    );
    expect(aliceAsBobDefault.person).not.toHaveProperty("email");
    expect(aliceAsBobDefault.authUser).toBeUndefined();
    expect(aliceAsBobDefault.accounts).toBeUndefined();
    expect(aliceAsBobDefault.accessVisible).toBe(true);
    expect(aliceAsBobDefault.historyVisible).toBe(true);
    expect(aliceAsBobDefault.grants.map((g) => g.entitlement.code)).toEqual(["gl-core", "kc-ops"]);
    expect(aliceAsBobDefault.grants.find((g) => g.entitlement.code === "kc-ops")).toMatchObject({
      origin: "request",
      expiresAt: "2026-09-10T00:00:00.000Z",
      approvedBy: [{ login: "dir.sysowner" }],
    });
    expect(aliceAsBobDefault.history.map((h) => h.kind)).toEqual([
      "extension",
      "revocation",
      "grant",
      "request",
      "grant",
      "grant",
    ]);
    expect(aliceAsBobDefault.history.find((h) => h.kind === "revocation")).toMatchObject({
      revokeReason: "given_up",
      actor: { login: "alice.sokolova" },
    });

    // sysowner owns kcOps both via system_owner and entitlement_owner -> one row, inherited: false
    const sysownerCard = personCardSchema.parse(
      (await call("GET", `/api/people/${people.sysowner}`, "bob")).body,
    );
    expect(sysownerCard.owns).toEqual([
      {
        id: entitlements.kcDev,
        code: "kc-dev",
        name: "KC Developers",
        system: { code: "keycloak", name: "Keycloak", mark: expect.any(Number) },
        inherited: true,
      },
      {
        id: entitlements.kcOps,
        code: "kc-ops",
        name: "KC Operations",
        system: { code: "keycloak", name: "Keycloak", mark: expect.any(Number) },
        inherited: false,
      },
    ]);

    // Independence: accessVisibility = all, requestVisibility = participants -> Bob sees grants but NOT history
    await setVisibility({ accessVisibility: "all", requestVisibility: "participants" });
    const accessYesHistoryNo = personCardSchema.parse(
      (await call("GET", `/api/people/${people.alice}`, "bob")).body,
    );
    expect(accessYesHistoryNo.accessVisible).toBe(true);
    expect(accessYesHistoryNo.grants).toHaveLength(2);
    expect(accessYesHistoryNo.historyVisible).toBe(false);
    expect(accessYesHistoryNo.history).toEqual([]);

    // Independence: accessVisibility = admins, requestVisibility = all -> Bob sees history but NOT grants
    await setVisibility({ accessVisibility: "admins", requestVisibility: "all" });
    const accessNoHistoryYes = personCardSchema.parse(
      (await call("GET", `/api/people/${people.alice}`, "bob")).body,
    );
    expect(accessNoHistoryYes.accessVisible).toBe(false);
    expect(accessNoHistoryYes.grants).toEqual([]);
    expect(accessNoHistoryYes.historyVisible).toBe(true);
    expect(accessNoHistoryYes.history.length).toBeGreaterThan(0);

    // owners_admins: entowner sees only gl-core grant on Alice; sysowner sees only kc-ops grant on Alice; Bob sees none
    await setVisibility({ accessVisibility: "owners_admins", requestVisibility: "participants" });
    const asEntOwner = personCardSchema.parse(
      (await call("GET", `/api/people/${people.alice}`, "entowner")).body,
    );
    expect(asEntOwner.accessVisible).toBe(true);
    expect(asEntOwner.grants.map((g) => g.entitlement.code)).toEqual(["gl-core"]);
    expect(asEntOwner.historyVisible).toBe(false);
    expect(asEntOwner.history).toEqual([]);

    const asSysOwner = personCardSchema.parse(
      (await call("GET", `/api/people/${people.alice}`, "sysowner")).body,
    );
    expect(asSysOwner.accessVisible).toBe(true);
    expect(asSysOwner.grants.map((g) => g.entitlement.code)).toEqual(["kc-ops"]);

    const asRegular = personCardSchema.parse(
      (await call("GET", `/api/people/${people.alice}`, "bob")).body,
    );
    expect(asRegular.accessVisible).toBe(false);
    expect(asRegular.grants).toEqual([]);

    // Strictest settings (admins + participants): Alice ALWAYS sees her own grants & history, but NOT admin-only fields
    await setVisibility({ accessVisibility: "admins", requestVisibility: "participants" });
    const aliceSelf = personCardSchema.parse(
      (await call("GET", `/api/people/${people.alice}`, "alice")).body,
    );
    expect(aliceSelf.accessVisible).toBe(true);
    expect(aliceSelf.grants).toHaveLength(2);
    expect(aliceSelf.historyVisible).toBe(true);
    expect(aliceSelf.history.length).toBeGreaterThan(0);
    expect(aliceSelf.person).not.toHaveProperty("email");
    expect(aliceSelf.authUser).toBeUndefined();
    expect(aliceSelf.accounts).toBeUndefined();

    // Admin sees email, authUser, accounts (with snapshot email), grants, and history
    const aliceAdmin = personCardSchema.parse(
      (await call("GET", `/api/people/${people.alice}`, "admin")).body,
    );
    expect(aliceAdmin.person.email).toBe("alice.sokolova@example.com");
    expect(aliceAdmin.authUser).toEqual({ id: "auth-alice", role: "user", banned: false });
    expect(aliceAdmin.accounts).toEqual([
      {
        id: expect.any(Number),
        system: { code: "gitlab", name: "GitLab", mark: expect.any(Number) },
        externalId: "gl-alice-42",
        login: "alice.sokolova",
        personId: people.alice,
        createdByDopusk: false,
        createdAt: "2026-06-02T08:00:00.000Z",
      },
      {
        id: expect.any(Number),
        system: { code: "keycloak", name: "Keycloak", mark: expect.any(Number) },
        externalId: "kc-alice-sub",
        login: "alice.sokolova",
        email: "alice.kc@example.com",
        personId: people.alice,
        createdByDopusk: true,
        createdAt: "2026-06-01T08:00:00.000Z",
      },
    ]);
    expect(aliceAdmin.accessVisible).toBe(true);
    expect(aliceAdmin.historyVisible).toBe(true);

    const carolAdmin = personCardSchema.parse(
      (await call("GET", `/api/people/${people.carol}`, "admin")).body,
    );
    expect(carolAdmin.authUser).toEqual({
      id: "auth-carol",
      role: "user",
      banned: true,
      banReason: "Offboarded",
    });

    expect((await call("GET", "/api/people/999999", "admin")).status).toBe(404);
  });

  it("shows the last failed revocation until a retry is queued", async () => {
    await setVisibility({ accessVisibility: "all" });
    await db
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: "manual" })
      .where("id", "=", String(grants.aliceGlCore))
      .execute();
    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: String(grants.aliceGlCore),
        idempotency_key: `sync_grant:${grants.aliceGlCore}:revoking:test`,
        status: "failed",
        result: { kind: "permanent", code: "system_denied" },
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    try {
      const mine = grantsMineResponseSchema.parse(
        (await call("GET", "/api/grants/mine", "alice")).body,
      );
      const holder = entitlementHoldersResponseSchema.parse(
        (await call("GET", `/api/entitlements/${entitlements.glCore}/holders`, "admin")).body,
      );
      const person = personCardSchema.parse(
        (await call("GET", `/api/people/${people.alice}`, "admin")).body,
      );
      expect(mine.items.find((item) => item.id === grants.aliceGlCore)).toMatchObject({
        status: "revoking",
        lastRevokeError: "system_denied",
      });
      expect(holder.items.find((item) => item.grantId === grants.aliceGlCore)).toMatchObject({
        status: "revoking",
        lastRevokeError: "system_denied",
      });
      expect(person.grants?.find((item) => item.id === grants.aliceGlCore)).toMatchObject({
        status: "revoking",
        lastRevokeError: "system_denied",
      });
      await db
        .updateTable("outbox_task")
        .set({ result: { kind: "retryable" }, last_error: "connection refused" })
        .where("id", "=", task.id)
        .execute();
      const retryable = grantsMineResponseSchema.parse(
        (await call("GET", "/api/grants/mine", "alice")).body,
      );
      expect(retryable.items.find((item) => item.id === grants.aliceGlCore)?.lastRevokeError).toBe(
        "system_unavailable",
      );
      await db
        .insertInto("outbox_task")
        .values({
          operation: "sync_grant",
          grant_id: String(grants.aliceGlCore),
          idempotency_key: `sync_grant:${grants.aliceGlCore}:revoking:retry`,
          status: "queued",
        })
        .execute();
      const retried = grantsMineResponseSchema.parse(
        (await call("GET", "/api/grants/mine", "alice")).body,
      );
      expect(retried.items.find((item) => item.id === grants.aliceGlCore)).not.toHaveProperty(
        "lastRevokeError",
      );
    } finally {
      await db
        .deleteFrom("outbox_task")
        .where("grant_id", "=", String(grants.aliceGlCore))
        .where("id", ">=", task.id)
        .execute();
      await db
        .updateTable("access_grant")
        .set({ status: "active", revoke_reason: null })
        .where("id", "=", String(grants.aliceGlCore))
        .execute();
    }
  });

  it("counts revoking grants among visible holders", async () => {
    await setVisibility({ accessVisibility: "all" });
    await db
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: "manual" })
      .where("id", "=", String(grants.aliceGlCore))
      .execute();
    try {
      const card = catalogDetailSchema.parse(
        (await call("GET", `/api/catalog/${entitlements.glCore}`, "admin")).body,
      );
      const holders = entitlementHoldersResponseSchema.parse(
        (await call("GET", `/api/entitlements/${entitlements.glCore}/holders`, "admin")).body,
      );
      expect(card.holdersCount).toBe(holders.items.length);
    } finally {
      await db
        .updateTable("access_grant")
        .set({ status: "active", revoke_reason: null })
        .where("id", "=", String(grants.aliceGlCore))
        .execute();
    }
  });

  it("enforces accessVisibility on GET /api/entitlements/:id/holders", async () => {
    await setVisibility({ accessVisibility: "all" });

    const allHolders = entitlementHoldersResponseSchema.parse(
      (await call("GET", `/api/entitlements/${entitlements.glCore}/holders`, "bob")).body,
    );
    expect(allHolders.items.map((h) => h.person.login)).toEqual([
      "alice.sokolova",
      "bob.contractor",
    ]);

    // Cursor pagination on holders
    const page1 = entitlementHoldersResponseSchema.parse(
      (await call("GET", `/api/entitlements/${entitlements.glCore}/holders?limit=1`, "bob")).body,
    );
    expect(page1.items.map((h) => h.person.login)).toEqual(["alice.sokolova"]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = entitlementHoldersResponseSchema.parse(
      (
        await call(
          "GET",
          `/api/entitlements/${entitlements.glCore}/holders?limit=1&cursor=${encodeURIComponent(page1.nextCursor ?? "")}`,
          "bob",
        )
      ).body,
    );
    expect(page2.items.map((h) => h.person.login)).toEqual(["bob.contractor"]);
    expect(page2.nextCursor).toBeNull();

    // owners_admins: owner sees holders ONLY of their own resources; regular user gets forbidden
    await setVisibility({ accessVisibility: "owners_admins" });

    const regularHolders = await call(
      "GET",
      `/api/entitlements/${entitlements.glCore}/holders`,
      "bob",
    );
    expect(regularHolders.status).toBe(403);
    expect(errorEnvelopeSchema.parse(regularHolders.body)).toMatchObject({
      code: "forbidden",
      details: { reason: "visibility" },
    });

    const entOwnerOwnHolders = entitlementHoldersResponseSchema.parse(
      (await call("GET", `/api/entitlements/${entitlements.glCore}/holders`, "entowner")).body,
    );
    expect(entOwnerOwnHolders.items).toHaveLength(2);

    const entOwnerOtherHolders = await call(
      "GET",
      `/api/entitlements/${entitlements.kcOps}/holders`,
      "entowner",
    );
    expect(entOwnerOtherHolders.status).toBe(403);

    const sysOwnerKcHolders = entitlementHoldersResponseSchema.parse(
      (await call("GET", `/api/entitlements/${entitlements.kcOps}/holders`, "sysowner")).body,
    );
    expect(sysOwnerKcHolders.items.map((h) => h.person.login)).toEqual(["alice.sokolova"]);

    // admins: only admin sees holders; owners and regular users get forbidden
    await setVisibility({ accessVisibility: "admins" });

    const ownerBlocked = await call(
      "GET",
      `/api/entitlements/${entitlements.glCore}/holders`,
      "entowner",
    );
    expect(ownerBlocked.status).toBe(403);
    expect(errorEnvelopeSchema.parse(ownerBlocked.body)).toMatchObject({
      code: "forbidden",
      details: { reason: "visibility" },
    });

    const adminHolders = entitlementHoldersResponseSchema.parse(
      (await call("GET", `/api/entitlements/${entitlements.glCore}/holders`, "admin")).body,
    );
    expect(adminHolders.items).toHaveLength(2);

    expect((await call("GET", "/api/entitlements/999999/holders", "admin")).status).toBe(404);
  });

  it("reads without mutating data, restricts PATCH /api/admin/people/:id to admins and audits updates", async () => {
    const beforeAuditCount = Number(
      (
        await sql<{
          count: string;
        }>`SELECT count(*)::text AS count FROM audit_event WHERE object_type = 'person'`.execute(db)
      ).rows[0]?.count ?? 0,
    );

    await call("GET", "/api/people", "bob");
    await call("GET", `/api/people/${people.alice}`, "bob");
    await call("GET", `/api/entitlements/${entitlements.glCore}/holders`, "admin");

    const afterReadAuditCount = Number(
      (
        await sql<{
          count: string;
        }>`SELECT count(*)::text AS count FROM audit_event WHERE object_type = 'person'`.execute(db)
      ).rows[0]?.count ?? 0,
    );
    expect(afterReadAuditCount).toBe(beforeAuditCount);

    // Non-admin cannot PATCH
    const forbidden = await call("PATCH", `/api/admin/people/${people.bob}`, "bob", {
      title: "Hacked",
    });
    expect(forbidden.status).toBe(403);

    const ownerForbidden = await call("PATCH", `/api/admin/people/${people.bob}`, "entowner", {
      title: "Hacked",
    });
    expect(ownerForbidden.status).toBe(403);

    // Validation on empty fullName
    const blankName = await call("PATCH", `/api/admin/people/${people.bob}`, "admin", {
      fullName: "   ",
    });
    expect(blankName.status).toBe(422);

    expect(
      (await call("PATCH", "/api/admin/people/999999", "admin", { title: "Lead" })).status,
    ).toBe(404);

    const correlationId = "77777777-7777-4777-8777-777777777777";
    const updatedRes = await call(
      "PATCH",
      `/api/admin/people/${people.bob}`,
      "admin",
      {
        fullName: "Robert Miller",
        title: "Principal Consultant",
        team: null,
      },
      { "x-correlation-id": correlationId },
    );
    expect(updatedRes.status).toBe(200);
    const updated = personDirectoryItemSchema.parse(updatedRes.body);
    expect(updated).toEqual({
      id: people.bob,
      login: "bob.contractor",
      fullName: "Robert Miller",
      kind: "guest",
      status: "active",
      title: "Principal Consultant",
      email: "bob.miller@example.com",
    });

    const events = await db
      .selectFrom("audit_event")
      .selectAll()
      .where("correlation_id", "=", correlationId)
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: AUDIT_ACTION.PERSON_UPDATED,
      object_type: "person",
      object_id: String(people.bob),
      actor_kind: "user",
      actor_login: "dir.admin",
      details: {
        login: "bob.contractor",
        before: {
          fullName: "Bob Miller",
          title: "Consultant",
          team: "External",
        },
        after: {
          fullName: "Robert Miller",
          title: "Principal Consultant",
          team: null,
        },
      },
    });
  });

  describe("person merge", () => {
    let keptId: number;
    let sourceId: number;
    let keycloakId: string;
    let gitlabId: string;

    const mergePath = (id: number) => `/api/people/${id}/merge`;
    const previewPath = (id: number, source: number) =>
      `/api/people/${id}/merge-preview?sourceId=${source}`;
    const insertPerson = async (login: string, fullName: string, email: string | null) =>
      Number(
        (
          await db
            .insertInto("person")
            .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    const personRow = (id: number) =>
      db
        .selectFrom("person")
        .select(["status", "email", "merged_into"])
        .where("id", "=", String(id))
        .executeTakeFirstOrThrow();
    const outboxCount = async () =>
      Number(
        (
          await db
            .selectFrom("outbox_task")
            .select((eb) => eb.fn.countAll<string>().as("count"))
            .executeTakeFirstOrThrow()
        ).count,
      );

    beforeAll(async () => {
      const systemId = async (code: string) =>
        (
          await db
            .selectFrom("target_system")
            .select("id")
            .where("code", "=", code)
            .executeTakeFirstOrThrow()
        ).id;
      keycloakId = await systemId("keycloak");
      gitlabId = await systemId("gitlab");
      // A kept person with an account of its own in Keycloak and a source known only to GitLab.
      keptId = await insertPerson("merge.kept", "Merge Kept", null);
      sourceId = await insertPerson("merge.source", "Merge Source", "merge.source@example.com");
      await db
        .insertInto("external_account")
        .values([
          {
            system_id: keycloakId,
            external_id: "kc-merge-kept",
            login: "merge.kept",
            person_id: String(keptId),
            created_by_dopusk: true,
          },
          {
            system_id: gitlabId,
            external_id: "gl-merge-source",
            login: "merge.source",
            person_id: String(sourceId),
            created_by_dopusk: false,
          },
        ])
        .execute();
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: gitlabId,
          code: "gl-merge",
          name: "GL Merge",
          external_ref: { object: "group:merge" },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("access_grant")
        .values({
          person_id: String(sourceId),
          entitlement_id: entitlement.id,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .execute();
    });

    it("answers 401 without a session and 403 to a non-admin before reading the body or query", async () => {
      for (const [method, path, body] of [
        ["GET", previewPath(keptId, sourceId)],
        ["POST", mergePath(keptId), { sourceId }],
      ] as const) {
        expect((await call(method, path)).status).toBe(401);
        expect(await call(method, path, "alice", body)).toMatchObject({
          status: 403,
          body: { code: "forbidden", details: { reason: "admin_required" } },
        });
      }
      expect(
        (await call("GET", `${mergePath(keptId)}-preview?sourceId=not-a-number`, "alice")).status,
      ).toBe(403);
      expect((await call("POST", mergePath(keptId), "alice", ["invalid"])).status).toBe(403);
    });

    it("previews the move and merges in one transaction with one audit event and no queued task", async () => {
      const expected = {
        canMerge: true,
        blockers: [],
        moves: { accounts: 1, grants: 1, bundleGrants: 0, requests: 0, approvals: 0, owners: 0 },
      };
      const tasksBefore = await outboxCount();

      const preview = await call("GET", previewPath(keptId, sourceId), "admin");

      expect(preview.status).toBe(200);
      expect(personMergePreviewResponseSchema.parse(preview.body)).toEqual(expected);

      const merged = await call("POST", mergePath(keptId), "admin", { sourceId });

      expect(merged.status).toBe(200);
      expect(merged.body).toEqual(preview.body);
      expect(await personRow(keptId)).toMatchObject({
        status: "active",
        email: "merge.source@example.com",
        merged_into: null,
      });
      expect(await personRow(sourceId)).toMatchObject({
        status: "disabled",
        email: null,
        merged_into: String(keptId),
      });
      const holders = await db
        .selectFrom("external_account")
        .select(["external_id", "person_id"])
        .where("external_id", "in", ["kc-merge-kept", "gl-merge-source"])
        .orderBy("external_id")
        .execute();
      expect(holders).toEqual([
        { external_id: "gl-merge-source", person_id: String(keptId) },
        { external_id: "kc-merge-kept", person_id: String(keptId) },
      ]);
      expect(await outboxCount()).toBe(tasksBefore);

      const events = await db
        .selectFrom("audit_event")
        .selectAll()
        .where("action", "=", AUDIT_ACTION.PERSON_MERGED)
        .execute();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        object_type: "person",
        object_id: String(keptId),
        actor_kind: "user",
        actor_login: "dir.admin",
        details: {
          login: "merge.kept",
          mergedPersonId: sourceId,
          mergedLogin: "merge.source",
          moved: expected.moves,
        },
      });
    });

    it("applies merge trust rules to every configured sign-in system only", async () => {
      for (const [code, blocked] of [
        ["keycloak", true],
        ["gitlab", true],
        ["forge", true],
        ["tracker", false],
      ] as const) {
        const email = `merge.${code}.shared@example.com`;
        await insertPerson(`merge.${code}.owner`, "Owner", email);
        const target = await insertPerson(`merge.${code}.target`, "Target", null);
        const source = Number(
          (
            await db
              .insertInto("person")
              .values({
                login: `merge.${code}.source`,
                full_name: "Source",
                email,
                kind: "legacy",
                status: "active",
              })
              .returning("id")
              .executeTakeFirstOrThrow()
          ).id,
        );
        const system = await db
          .selectFrom("target_system")
          .select("id")
          .where("code", "=", code)
          .executeTakeFirstOrThrow();
        const account = await db
          .insertInto("external_account")
          .values({
            system_id: system.id,
            external_id: `merge-${code}-untrusted`,
            login: `merge.${code}.source`,
            person_id: String(source),
            person_imported_at: clock.now(),
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const preview = await call("GET", previewPath(target, source), "admin");
        expect(preview.body).toMatchObject({
          canMerge: !blocked,
          blockers: blocked
            ? [{ reason: "merge_identity_link_untrusted", accountId: Number(account.id) }]
            : [],
        });
        const result = await call("POST", mergePath(target), "admin", { sourceId: source });
        expect(result.status).toBe(blocked ? 409 : 200);
      }
    });

    it("refuses a blocked merge with the full list, validates input and changes nothing", async () => {
      // The kept person now holds a GitLab account, so another GitLab account cannot join it.
      const other = await insertPerson("merge.other", "Merge Other", "merge.other@example.com");
      await db
        .insertInto("external_account")
        .values({
          system_id: gitlabId,
          external_id: "gl-merge-other",
          login: "merge.other",
          person_id: String(other),
        })
        .execute();
      const blockers = [{ reason: "merge_same_system_account", systemCode: "gitlab" }];

      expect(await call("GET", previewPath(keptId, other), "admin")).toMatchObject({
        status: 200,
        body: { canMerge: false, blockers },
      });
      const before = await personRow(other);
      const refused = await call("POST", mergePath(keptId), "admin", { sourceId: other });

      expect(refused.status).toBe(409);
      expect(errorEnvelopeSchema.parse(refused.body)).toMatchObject({
        code: "conflict",
        details: { reason: "merge_blocked" },
      });
      expect((refused.body as { details: { blockers: unknown } }).details.blockers).toEqual(
        blockers,
      );
      expect(await personRow(other)).toEqual(before);

      // The administrator's own person is refused on either side.
      expect(
        await call("POST", mergePath(people.admin), "admin", { sourceId: other }),
      ).toMatchObject({
        status: 409,
        body: {
          code: "conflict",
          details: {
            reason: "merge_blocked",
            blockers: [{ reason: "own_account", personId: people.admin }],
          },
        },
      });
      expect(
        await call("POST", mergePath(keptId), "admin", { sourceId: people.admin }),
      ).toMatchObject({
        status: 409,
        body: {
          details: {
            blockers: expect.arrayContaining([{ reason: "own_account", personId: people.admin }]),
          },
        },
      });

      expect((await call("POST", mergePath(keptId), "admin", { sourceId: 0 })).status).toBe(422);
      expect((await call("POST", mergePath(keptId), "admin", {})).status).toBe(422);
      expect(
        (await call("GET", `${mergePath(keptId)}-preview?sourceId=not-a-number`, "admin")).status,
      ).toBe(422);
      expect((await call("GET", `${mergePath(keptId)}-preview`, "admin")).status).toBe(422);
      expect(
        await call("POST", mergePath(keptId), "admin", { sourceId: 999_999_999 }),
      ).toMatchObject({
        status: 404,
        body: { code: "not_found" },
      });
      expect(
        await call("GET", `/api/people/999999/merge-preview?sourceId=${other}`, "admin"),
      ).toMatchObject({ status: 404, body: { code: "not_found" } });
    });

    it("hides merged people from GET /api/people unless includeMerged=true and exposes mergedInto on list and card", async () => {
      const hiddenDefault = await call("GET", "/api/people?q=merge.source", "admin");
      expect(hiddenDefault.status).toBe(200);
      expect(
        peopleListResponseSchema.parse(hiddenDefault.body).items.map((item) => item.id),
      ).toEqual([keptId]);

      const hiddenDisabled = await call(
        "GET",
        "/api/people?q=merge.source&status=disabled&includeMerged=false",
        "admin",
      );
      expect(hiddenDisabled.status).toBe(200);
      expect(peopleListResponseSchema.parse(hiddenDisabled.body).items).toEqual([]);

      const shownMerged = await call(
        "GET",
        "/api/people?q=merge.source&includeMerged=true",
        "admin",
      );
      expect(shownMerged.status).toBe(200);
      const parsedList = peopleListResponseSchema.parse(shownMerged.body);
      const mergedItem = parsedList.items.find((item) => item.id === sourceId);
      expect(mergedItem).toMatchObject({
        id: sourceId,
        login: "merge.source",
        status: "disabled",
        mergedInto: {
          id: keptId,
          login: "merge.kept",
          fullName: "Merge Kept",
          kind: "employee",
          status: "active",
        },
      });

      const adminCardRes = await call("GET", `/api/people/${sourceId}`, "admin");
      expect(adminCardRes.status).toBe(200);
      expect(personCardSchema.parse(adminCardRes.body).person.mergedInto).toEqual(
        mergedItem?.mergedInto,
      );

      const userCardRes = await call("GET", `/api/people/${sourceId}`, "alice");
      expect(userCardRes.status).toBe(200);
      expect(personCardSchema.parse(userCardRes.body).person.mergedInto).toEqual(
        mergedItem?.mergedInto,
      );
    });

    it("merges a disabled source keeping its accounts and sign-in user, moves closed grants and history, and hides it from duplicates", async () => {
      const kept = await insertPerson(
        "merge.off.kept",
        "Offboarded Duplicate",
        "merge.off.dup@example.com",
      );
      const disabledSource = Number(
        (
          await db
            .insertInto("person")
            .values({
              login: "merge.off.source",
              full_name: "Offboarded Duplicate",
              email: null,
              kind: "employee",
              status: "disabled",
              disabled_at: new Date("2026-06-18T10:00:00.000Z"),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
      const third = await insertPerson(
        "merge.off.third",
        "Merge Off Third",
        "merge.off.third@example.com",
      );

      await db
        .insertInto("external_account")
        .values([
          {
            system_id: keycloakId,
            external_id: "kc-off-kept",
            login: "merge.off.kept",
            person_id: String(kept),
            created_by_dopusk: true,
          },
          {
            system_id: gitlabId,
            external_id: "gl-off-kept",
            login: "merge.off.kept",
            person_id: String(kept),
            created_by_dopusk: false,
          },
          {
            system_id: keycloakId,
            external_id: "kc-off-source",
            login: "merge.off.source",
            person_id: String(disabledSource),
            created_by_dopusk: true,
            synced_email: "merge.off.source@example.com",
            disabled_at: new Date("2026-06-18T10:00:00.000Z"),
          },
          {
            system_id: gitlabId,
            external_id: "gl-off-source",
            login: "merge.off.source",
            person_id: String(disabledSource),
            created_by_dopusk: false,
            disabled_at: new Date("2026-06-18T10:00:00.000Z"),
          },
        ])
        .execute();

      await db
        .insertInto("auth_user")
        .values({
          id: "auth-merge-off-source",
          name: "Offboarded Duplicate",
          email: "merge.off.auth@example.com",
          role: "user",
          banned: true,
          ban_reason: "Offboarded",
          person_id: String(disabledSource),
          locale: "en",
        })
        .execute();

      const entRevoked = await db
        .insertInto("entitlement")
        .values({
          system_id: gitlabId,
          code: "gl-off-revoked",
          name: "GL Off Revoked",
          external_ref: { object: "group:off-revoked" },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const entFailed = await db
        .insertInto("entitlement")
        .values({
          system_id: gitlabId,
          code: "gl-off-failed",
          name: "GL Off Failed",
          external_ref: { object: "group:off-failed" },
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const revokedValidFrom = new Date("2026-06-01T08:00:00.000Z");
      const revokedExpiresAt = new Date("2026-09-01T08:00:00.000Z");
      const revokedAt = new Date("2026-06-18T10:00:00.000Z");
      const failedValidFrom = new Date("2026-06-02T08:00:00.000Z");
      const failedExpiresAt = new Date("2026-08-02T08:00:00.000Z");

      const revokedGrant = await db
        .insertInto("access_grant")
        .values({
          person_id: String(disabledSource),
          entitlement_id: entRevoked.id,
          origin: "import",
          status: "revoked",
          valid_from: revokedValidFrom,
          expires_at: revokedExpiresAt,
          revoked_at: revokedAt,
          revoke_reason: "offboarding",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const failedGrant = await db
        .insertInto("access_grant")
        .values({
          person_id: String(disabledSource),
          entitlement_id: entFailed.id,
          origin: "import",
          status: "failed",
          valid_from: failedValidFrom,
          expires_at: failedExpiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const closedReq = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(disabledSource),
          beneficiary_id: String(disabledSource),
          justification: "Historical request",
          status: "completed",
          created_at: new Date("2026-06-03T09:00:00.000Z"),
          closed_at: new Date("2026-06-03T10:00:00.000Z"),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const bundle = await db
        .insertInto("access_bundle")
        .values({ code: "off-bundle-closed", name: "Off Bundle Closed" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const revokedBundle = await db
        .insertInto("bundle_grant")
        .values({
          person_id: String(disabledSource),
          bundle_id: bundle.id,
          request_id: closedReq.id,
          status: "revoked",
          valid_from: revokedValidFrom,
          expires_at: revokedExpiresAt,
          revoked_at: revokedAt,
          revoke_reason: "offboarding",
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const foreignReq = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(third),
          beneficiary_id: String(third),
          justification: "Approved by disabled source",
          status: "completed",
          created_at: new Date("2026-06-04T09:00:00.000Z"),
          closed_at: new Date("2026-06-04T10:00:00.000Z"),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const foreignItem = await db
        .insertInto("request_item")
        .values({
          request_id: foreignReq.id,
          entitlement_id: entRevoked.id,
          kind: "grant",
          status: "provisioned",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("approval")
        .values({
          request_item_id: foreignItem.id,
          step: 1,
          approver_id: String(disabledSource),
          decision: "approved",
          decided_at: new Date("2026-06-04T09:30:00.000Z"),
        })
        .execute();

      const dupBefore = peopleDuplicatesResponseSchema.parse(
        (await call("GET", "/api/people/duplicates", "admin")).body,
      );
      expect(
        dupBefore.items.some(
          (pair) =>
            (pair.leftPerson.id === kept && pair.rightPerson.id === disabledSource) ||
            (pair.leftPerson.id === disabledSource && pair.rightPerson.id === kept),
        ),
      ).toBe(true);

      const expected = {
        canMerge: true,
        blockers: [],
        moves: { accounts: 0, grants: 2, bundleGrants: 1, requests: 1, approvals: 1, owners: 0 },
      };
      const tasksBefore = await outboxCount();

      const preview = await call("GET", previewPath(kept, disabledSource), "admin");
      expect(preview.status).toBe(200);
      expect(personMergePreviewResponseSchema.parse(preview.body)).toEqual(expected);

      const merged = await call("POST", mergePath(kept), "admin", { sourceId: disabledSource });
      expect(merged.status).toBe(200);
      expect(merged.body).toEqual(preview.body);
      expect(await outboxCount()).toBe(tasksBefore);

      expect(await personRow(disabledSource)).toMatchObject({
        status: "disabled",
        email: null,
        merged_into: String(kept),
      });

      const accounts = await db
        .selectFrom("external_account")
        .select(["external_id", "person_id", "synced_email"])
        .where("external_id", "in", [
          "kc-off-kept",
          "gl-off-kept",
          "kc-off-source",
          "gl-off-source",
        ])
        .orderBy("external_id")
        .execute();
      expect(accounts).toEqual([
        { external_id: "gl-off-kept", person_id: String(kept), synced_email: null },
        { external_id: "gl-off-source", person_id: String(disabledSource), synced_email: null },
        { external_id: "kc-off-kept", person_id: String(kept), synced_email: null },
        {
          external_id: "kc-off-source",
          person_id: String(disabledSource),
          synced_email: "merge.off.source@example.com",
        },
      ]);

      const sourceAuthUser = await db
        .selectFrom("auth_user")
        .select(["id", "person_id"])
        .where("id", "=", "auth-merge-off-source")
        .executeTakeFirstOrThrow();
      expect(sourceAuthUser.person_id).toBe(String(disabledSource));

      const movedGrants = await db
        .selectFrom("access_grant")
        .select([
          "id",
          "person_id",
          "status",
          "valid_from",
          "expires_at",
          "revoked_at",
          "revoke_reason",
        ])
        .where("id", "in", [revokedGrant.id, failedGrant.id])
        .orderBy("id")
        .execute();
      expect(movedGrants).toEqual([
        {
          id: revokedGrant.id,
          person_id: String(kept),
          status: "revoked",
          valid_from: revokedValidFrom,
          expires_at: revokedExpiresAt,
          revoked_at: revokedAt,
          revoke_reason: "offboarding",
        },
        {
          id: failedGrant.id,
          person_id: String(kept),
          status: "failed",
          valid_from: failedValidFrom,
          expires_at: failedExpiresAt,
          revoked_at: null,
          revoke_reason: null,
        },
      ]);

      const movedBundle = await db
        .selectFrom("bundle_grant")
        .select(["person_id", "status", "revoked_at", "revoke_reason"])
        .where("id", "=", revokedBundle.id)
        .executeTakeFirstOrThrow();
      expect(movedBundle).toEqual({
        person_id: String(kept),
        status: "revoked",
        revoked_at: revokedAt,
        revoke_reason: "offboarding",
      });

      const dupAfter = peopleDuplicatesResponseSchema.parse(
        (await call("GET", "/api/people/duplicates", "admin")).body,
      );
      expect(
        dupAfter.items.some(
          (pair) => pair.leftPerson.id === disabledSource || pair.rightPerson.id === disabledSource,
        ),
      ).toBe(false);

      // Sign-in via the merged disabled source's auth_user or identity account is refused,
      // while the kept person's own identity account still signs in.
      expect(
        await evaluateOidcSignIn(db, {
          action: "sign-in",
          userId: "auth-merge-off-source",
          email: "merge.off.auth@example.com",
          emailVerified: true,
          identitySystem: "keycloak",
          clock,
        }),
      ).toEqual({ allowed: false, reason: "sign_in_blocked" });
      expect(
        await evaluateOidcSignIn(db, {
          action: "create-user",
          sub: "kc-off-source",
          email: "merge.off.other@example.com",
          emailVerified: false,
          identitySystem: "keycloak",
          clock,
        }),
      ).toEqual({ allowed: false, reason: "person_disabled" });
      expect(
        await evaluateOidcSignIn(db, {
          action: "create-user",
          sub: "kc-off-kept",
          email: "merge.off.kept.signin@example.com",
          emailVerified: false,
          identitySystem: "keycloak",
          clock,
        }),
      ).toEqual({ allowed: true, matchedStep: "external_account", personId: String(kept) });

      // An already-merged disabled person never merges again even though its accounts stay on it.
      const repeatPreview = await call("GET", previewPath(third, disabledSource), "admin");
      expect(repeatPreview.status).toBe(200);
      expect(repeatPreview.body).toEqual({
        canMerge: false,
        blockers: [{ reason: "merge_person_disabled", personId: disabledSource }],
        moves: { accounts: 0, grants: 0, bundleGrants: 0, requests: 0, approvals: 0, owners: 0 },
      });
      const repeatMerge = await call("POST", mergePath(third), "admin", {
        sourceId: disabledSource,
      });
      expect(repeatMerge.status).toBe(409);
      expect(repeatMerge.body).toMatchObject({
        code: "conflict",
        details: {
          reason: "merge_blocked",
          blockers: [{ reason: "merge_person_disabled", personId: disabledSource }],
        },
      });
    });

    it("refuses a disabled source with open grants, active bundle grants, ownerships or active service identities, and checks untrusted trust only on moving/kept accounts", async () => {
      const target = await insertPerson(
        "merge.off.guard.kept",
        "Guard Kept",
        "merge.off.guard.kept@example.com",
      );
      const mkDisabled = async (
        login: string,
        kind: "employee" | "legacy" = "employee",
        email: string | null = null,
      ) =>
        Number(
          (
            await db
              .insertInto("person")
              .values({
                login,
                full_name: login,
                email,
                kind,
                status: "disabled",
                disabled_at: new Date("2026-06-18T10:00:00.000Z"),
              })
              .returning("id")
              .executeTakeFirstOrThrow()
          ).id,
        );

      // (1) Open grants in pending / active / revoking still block disabled source.
      for (const grantStatus of ["pending", "active", "revoking"] as const) {
        const src = await mkDisabled(`merge.off.open.${grantStatus}`);
        const ent = await db
          .insertInto("entitlement")
          .values({
            system_id: gitlabId,
            code: `gl-off-open-${grantStatus}`,
            name: `GL Off Open ${grantStatus}`,
            external_ref: { object: `group:off-open-${grantStatus}` },
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await db
          .insertInto("access_grant")
          .values({
            person_id: String(src),
            entitlement_id: ent.id,
            origin: "import",
            status: grantStatus,
            valid_from: clock.now(),
          })
          .execute();
        const preview = await call("GET", previewPath(target, src), "admin");
        expect(preview.status).toBe(200);
        expect(preview.body).toMatchObject({
          canMerge: false,
          blockers: expect.arrayContaining([{ reason: "merge_person_disabled", personId: src }]),
          moves: { accounts: 0 },
        });
        const refused = await call("POST", mergePath(target), "admin", { sourceId: src });
        expect(refused.status).toBe(409);
      }

      // (2) Active bundle_grant blocks disabled source with merge_person_disabled.
      const srcBundle = await mkDisabled("merge.off.active.bundle");
      const req = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(srcBundle),
          beneficiary_id: String(srcBundle),
          justification: "Active bundle fixture",
          status: "completed",
          created_at: clock.now(),
          closed_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const bundle = await db
        .insertInto("access_bundle")
        .values({ code: "off-bundle-active", name: "Off Bundle Active" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("bundle_grant")
        .values({
          person_id: String(srcBundle),
          bundle_id: bundle.id,
          request_id: req.id,
          status: "active",
          valid_from: clock.now(),
        })
        .execute();
      const bundlePreview = await call("GET", previewPath(target, srcBundle), "admin");
      expect(bundlePreview.status).toBe(200);
      expect(bundlePreview.body).toMatchObject({
        canMerge: false,
        blockers: [{ reason: "merge_person_disabled", personId: srcBundle }],
        moves: { accounts: 0, bundleGrants: 1 },
      });
      expect((await call("POST", mergePath(target), "admin", { sourceId: srcBundle })).status).toBe(
        409,
      );

      // (3) Entitlement owner, system owner, and active owned service identity still block.
      const srcEntOwner = await mkDisabled("merge.off.ent.owner");
      const ownedEnt = await db
        .insertInto("entitlement")
        .values({
          system_id: gitlabId,
          code: "gl-off-owned-ent",
          name: "GL Off Owned",
          external_ref: { object: "group:off-owned" },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: ownedEnt.id, person_id: String(srcEntOwner) })
        .execute();
      expect(
        (await call("POST", mergePath(target), "admin", { sourceId: srcEntOwner })).body,
      ).toMatchObject({
        code: "conflict",
        details: {
          reason: "merge_blocked",
          blockers: [{ reason: "merge_person_disabled", personId: srcEntOwner }],
        },
      });

      const srcSysOwner = await mkDisabled("merge.off.sys.owner");
      await db
        .insertInto("system_owner")
        .values({ system_id: gitlabId, person_id: String(srcSysOwner) })
        .execute();
      expect(
        (await call("POST", mergePath(target), "admin", { sourceId: srcSysOwner })).body,
      ).toMatchObject({
        code: "conflict",
        details: {
          reason: "merge_blocked",
          blockers: [{ reason: "merge_person_disabled", personId: srcSysOwner }],
        },
      });

      const srcActiveSi = await mkDisabled("merge.off.active.si");
      await db
        .insertInto("person")
        .values({
          login: "merge.off.owned.bot",
          full_name: "Owned Bot",
          kind: "service",
          status: "active",
          owner_id: String(srcActiveSi),
          purpose: "CI",
        })
        .execute();
      expect(
        (await call("POST", mergePath(target), "admin", { sourceId: srcActiveSi })).body,
      ).toMatchObject({
        code: "conflict",
        details: {
          reason: "merge_blocked",
          blockers: [{ reason: "merge_person_disabled", personId: srcActiveSi }],
        },
      });

      // (4) Untrusted sign-in link on disabled source does not block (account stays on source),
      // while untrusted sign-in link on target still blocks when source moves an import grant.
      const sharedEmail = "merge.off.trust.shared@example.com";
      await insertPerson("merge.off.trust.owner", "Trust Owner", sharedEmail);
      const emptyTarget = await insertPerson("merge.off.trust.target", "Trust Target", null);
      const untrustedSource = await mkDisabled("merge.off.trust.source", "legacy", sharedEmail);
      await db
        .insertInto("external_account")
        .values({
          system_id: keycloakId,
          external_id: "kc-off-untrusted-source",
          login: "merge.off.trust.source",
          person_id: String(untrustedSource),
          person_imported_at: clock.now(),
        })
        .execute();
      const untrustedSourcePreview = await call(
        "GET",
        previewPath(emptyTarget, untrustedSource),
        "admin",
      );
      expect(untrustedSourcePreview.status).toBe(200);
      expect(untrustedSourcePreview.body).toEqual({
        canMerge: true,
        blockers: [],
        moves: { accounts: 0, grants: 0, bundleGrants: 0, requests: 0, approvals: 0, owners: 0 },
      });
      expect(
        (await call("POST", mergePath(emptyTarget), "admin", { sourceId: untrustedSource })).status,
      ).toBe(200);

      const targetWithUntrusted = await insertPerson(
        "merge.off.trust.target-link",
        "Target With Untrusted",
        null,
      );
      const targetAccount = await db
        .insertInto("external_account")
        .values({
          system_id: keycloakId,
          external_id: "kc-off-target-untrusted",
          login: "merge.off.trust.target-link",
          person_id: String(targetWithUntrusted),
          created_by_dopusk: false,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const sourceWithClosedImport = await mkDisabled("merge.off.trust.closed-import");
      const kcEnt = await db
        .insertInto("entitlement")
        .values({
          system_id: keycloakId,
          code: "kc-off-import-closed",
          name: "KC Off Import Closed",
          external_ref: { object: "/off-import" },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("access_grant")
        .values({
          person_id: String(sourceWithClosedImport),
          entitlement_id: kcEnt.id,
          origin: "import",
          status: "revoked",
          valid_from: new Date("2026-06-01T08:00:00.000Z"),
          revoked_at: new Date("2026-06-18T10:00:00.000Z"),
          revoke_reason: "offboarding",
        })
        .execute();
      const targetTrustPreview = await call(
        "GET",
        previewPath(targetWithUntrusted, sourceWithClosedImport),
        "admin",
      );
      expect(targetTrustPreview.status).toBe(200);
      expect(targetTrustPreview.body).toMatchObject({
        canMerge: false,
        blockers: [
          { reason: "merge_identity_link_untrusted", accountId: Number(targetAccount.id) },
        ],
      });
      expect(
        (
          await call("POST", mergePath(targetWithUntrusted), "admin", {
            sourceId: sourceWithClosedImport,
          })
        ).status,
      ).toBe(409);

      // (5) Unbanned auth_user on a disabled+merged source is still refused by person_disabled.
      const unbannedTarget = await insertPerson(
        "merge.off.unbanned.kept",
        "Unbanned Kept",
        "merge.off.unbanned.kept@example.com",
      );
      const unbannedSource = await mkDisabled("merge.off.unbanned.source");
      await db
        .insertInto("auth_user")
        .values({
          id: "auth-merge-off-unbanned",
          name: "Unbanned Source",
          email: "merge.off.unbanned.source@example.com",
          role: "user",
          banned: false,
          person_id: String(unbannedSource),
          locale: "en",
        })
        .execute();
      expect(
        (await call("POST", mergePath(unbannedTarget), "admin", { sourceId: unbannedSource }))
          .status,
      ).toBe(200);
      expect(
        await evaluateOidcSignIn(db, {
          action: "sign-in",
          userId: "auth-merge-off-unbanned",
          email: "merge.off.unbanned.source@example.com",
          emailVerified: true,
          identitySystem: "keycloak",
          clock,
        }),
      ).toEqual({ allowed: false, reason: "person_disabled" });

      // (6) Active source with same-system account still triggers merge_same_system_account.
      const activeA = await insertPerson(
        "merge.active.same.a",
        "Active Same A",
        "merge.active.same.a@example.com",
      );
      const activeB = await insertPerson(
        "merge.active.same.b",
        "Active Same B",
        "merge.active.same.b@example.com",
      );
      await db
        .insertInto("external_account")
        .values([
          {
            system_id: keycloakId,
            external_id: "kc-active-same-a",
            login: "merge.active.same.a",
            person_id: String(activeA),
          },
          {
            system_id: keycloakId,
            external_id: "kc-active-same-b",
            login: "merge.active.same.b",
            person_id: String(activeB),
          },
        ])
        .execute();
      expect(await call("GET", previewPath(activeA, activeB), "admin")).toMatchObject({
        status: 200,
        body: {
          canMerge: false,
          blockers: [{ reason: "merge_same_system_account", systemCode: "keycloak" }],
        },
      });
      expect((await call("POST", mergePath(activeA), "admin", { sourceId: activeB })).status).toBe(
        409,
      );
    });

    it("keeps sign-in refused as person_disabled for every trust branch of a disabled source's unmoved sign-in account after merge", async () => {
      const mkDisabled = async (login: string, email: string | null) =>
        Number(
          (
            await db
              .insertInto("person")
              .values({
                login,
                full_name: login,
                email,
                kind: "employee",
                status: "disabled",
                disabled_at: new Date("2026-06-18T10:00:00.000Z"),
              })
              .returning("id")
              .executeTakeFirstOrThrow()
          ).id,
        );

      const setRegistration = async (registration: {
        mode: "closed" | "domain" | "open";
        allowedDomains?: string[];
      }) => {
        const current = await call("GET", "/api/admin/settings", "admin");
        expect(current.status).toBe(200);
        const updated = await call("PUT", "/api/admin/settings", "admin", {
          settings: { registration },
          revision: (current.body as { revision: number }).revision,
        });
        expect(updated.status).toBe(200);
      };

      const kcEnt = await db
        .insertInto("entitlement")
        .values({
          system_id: keycloakId,
          code: "kc-off-member-import-trust",
          name: "KC Off Member Import Trust",
          external_ref: { object: "/off-member-import-trust" },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const glEnt = await db
        .insertInto("entitlement")
        .values({
          system_id: gitlabId,
          code: "gl-off-member-import-trust",
          name: "GL Off Member Import Trust",
          external_ref: { object: "group:off-member-import-trust" },
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      // (1A) Member-imported identity account (created_by_dopusk=false, person_imported_at=null)
      // backed by a closed revoked import grant, merged into an active target with email=null.
      const kept1a = await insertPerson("merge.f1.1a.kept", "F1 1A Kept", null);
      const src1a = await mkDisabled("merge.f1.1a.source", "f1.1a@example.com");
      await db
        .insertInto("external_account")
        .values({
          system_id: keycloakId,
          external_id: "kc-f1-1a-source",
          login: "merge.f1.1a.source",
          person_id: String(src1a),
          created_by_dopusk: false,
          synced_email: "f1.1a@example.com",
          person_imported_at: null,
        })
        .execute();
      await db
        .insertInto("access_grant")
        .values({
          person_id: String(src1a),
          entitlement_id: kcEnt.id,
          origin: "import",
          status: "revoked",
          valid_from: new Date("2026-06-01T08:00:00.000Z"),
          revoked_at: new Date("2026-06-18T10:00:00.000Z"),
          revoke_reason: "offboarding",
        })
        .execute();
      expect(
        await evaluateOidcSignIn(db, {
          action: "create-user",
          sub: "kc-f1-1a-source",
          email: "f1.1a@example.com",
          emailVerified: true,
          identitySystem: "keycloak",
          clock,
        }),
      ).toEqual({ allowed: false, reason: "person_disabled" });
      expect((await call("POST", mergePath(kept1a), "admin", { sourceId: src1a })).status).toBe(
        200,
      );
      expect(await personRow(kept1a)).toMatchObject({ email: "f1.1a@example.com" });
      expect(
        await evaluateOidcSignIn(db, {
          action: "create-user",
          sub: "kc-f1-1a-source",
          email: "f1.1a@example.com",
          emailVerified: true,
          identitySystem: "keycloak",
          clock,
        }),
      ).toEqual({ allowed: false, reason: "person_disabled" });

      // (1B) Member-imported identity account backed by a closed failed import grant under
      // domain registration mode, merged into an active target that already has its own email.
      await setRegistration({ mode: "domain", allowedDomains: ["example.com"] });
      try {
        const kept1b = await insertPerson(
          "merge.f1.1b.kept",
          "F1 1B Kept",
          "f1.1b.kept@example.com",
        );
        const src1b = await mkDisabled("merge.f1.1b.source", "f1.1b.source@example.com");
        await db
          .insertInto("external_account")
          .values({
            system_id: keycloakId,
            external_id: "kc-f1-1b-source",
            login: "merge.f1.1b.source",
            person_id: String(src1b),
            created_by_dopusk: false,
            synced_email: "f1.1b.source@example.com",
            person_imported_at: null,
          })
          .execute();
        await db
          .insertInto("access_grant")
          .values({
            person_id: String(src1b),
            entitlement_id: kcEnt.id,
            origin: "import",
            status: "failed",
            valid_from: new Date("2026-06-01T08:00:00.000Z"),
          })
          .execute();
        expect(
          await evaluateOidcSignIn(db, {
            action: "create-user",
            sub: "kc-f1-1b-source",
            email: "f1.1b.source@example.com",
            emailVerified: true,
            identitySystem: "keycloak",
            clock,
          }),
        ).toEqual({ allowed: false, reason: "person_disabled" });
        expect((await call("POST", mergePath(kept1b), "admin", { sourceId: src1b })).status).toBe(
          200,
        );
        expect(
          await evaluateOidcSignIn(db, {
            action: "create-user",
            sub: "kc-f1-1b-source",
            email: "f1.1b.source@example.com",
            emailVerified: true,
            identitySystem: "keycloak",
            clock,
          }),
        ).toEqual({ allowed: false, reason: "person_disabled" });

        // (1C) Secondary sign-in provider (gitlab) with member-imported account and closed import grant.
        const kept1c = await insertPerson("merge.f1.1c.kept", "F1 1C Kept", null);
        const src1c = await mkDisabled("merge.f1.1c.source", "f1.1c@example.com");
        await db
          .insertInto("external_account")
          .values({
            system_id: gitlabId,
            external_id: "gl-f1-1c-source",
            login: "merge.f1.1c.source",
            person_id: String(src1c),
            created_by_dopusk: false,
            synced_email: "f1.1c@example.com",
            person_imported_at: null,
          })
          .execute();
        await db
          .insertInto("access_grant")
          .values({
            person_id: String(src1c),
            entitlement_id: glEnt.id,
            origin: "import",
            status: "revoked",
            valid_from: new Date("2026-06-01T08:00:00.000Z"),
            revoked_at: new Date("2026-06-18T10:00:00.000Z"),
            revoke_reason: "offboarding",
          })
          .execute();
        expect((await call("POST", mergePath(kept1c), "admin", { sourceId: src1c })).status).toBe(
          200,
        );
        expect(
          await evaluateOidcSignIn(db, {
            action: "create-user",
            sub: "gl-f1-1c-source",
            email: "f1.1c@example.com",
            emailVerified: true,
            identitySystem: "gitlab",
            clock,
          }),
        ).toEqual({ allowed: false, reason: "person_disabled" });

        // (2) People-imported account (person_imported_at != null, no import grant) when B donates email to A.
        const kept2 = await insertPerson("merge.f1.2.kept", "F1 2 Kept", null);
        const src2 = await mkDisabled("merge.f1.2.source", "f1.2@example.com");
        await db
          .insertInto("external_account")
          .values({
            system_id: keycloakId,
            external_id: "kc-f1-2-source",
            login: "merge.f1.2.source",
            person_id: String(src2),
            created_by_dopusk: false,
            synced_email: "f1.2@example.com",
            person_imported_at: new Date("2026-06-01T08:00:00.000Z"),
          })
          .execute();
        expect((await call("POST", mergePath(kept2), "admin", { sourceId: src2 })).status).toBe(
          200,
        );
        expect(
          await evaluateOidcSignIn(db, {
            action: "create-user",
            sub: "kc-f1-2-source",
            email: "f1.2@example.com",
            emailVerified: true,
            identitySystem: "keycloak",
            clock,
          }),
        ).toEqual({ allowed: false, reason: "person_disabled" });

        // (3) Snapshot emailVerified account (created_by_dopusk=false, person_imported_at=null, no import grant).
        const kept3 = await insertPerson("merge.f1.3.kept", "F1 3 Kept", null);
        const src3 = await mkDisabled("merge.f1.3.source", "f1.3@example.com");
        await db
          .insertInto("external_account")
          .values({
            system_id: keycloakId,
            external_id: "kc-f1-3-source",
            login: "merge.f1.3.source",
            person_id: String(src3),
            created_by_dopusk: false,
            person_imported_at: null,
          })
          .execute();
        await db
          .insertInto("external_object")
          .values({
            system_id: keycloakId,
            kind: "account",
            parent_external_id: "",
            external_id: "kc-f1-3-source",
            name: "F1 3 Source",
            attrs: JSON.stringify({ emailVerified: true }),
            seen_at: clock.now(),
          })
          .execute();
        expect((await call("POST", mergePath(kept3), "admin", { sourceId: src3 })).status).toBe(
          200,
        );
        expect(
          await evaluateOidcSignIn(db, {
            action: "create-user",
            sub: "kc-f1-3-source",
            email: "f1.3@example.com",
            emailVerified: true,
            identitySystem: "keycloak",
            clock,
          }),
        ).toEqual({ allowed: false, reason: "person_disabled" });
      } finally {
        await setRegistration({ mode: "closed", allowedDomains: [] });
      }
    });
  });

  describe("GET /api/people/duplicates (#284)", () => {
    it("returns duplicate suggestions for admin and refuses non-admin and unauthenticated callers", async () => {
      const unauthed = await call("GET", "/api/people/duplicates");
      expect(unauthed.status).toBe(401);

      const nonAdmin = await call("GET", "/api/people/duplicates", "alice");
      expect(nonAdmin.status).toBe(403);
      expect(errorEnvelopeSchema.parse(nonAdmin.body).details?.reason).toBe("admin_required");

      const dupA = await db
        .insertInto("person")
        .values({
          login: "dup.api.a",
          full_name: "Duplicate Api Person",
          email: "dup.api@example.com",
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const dupB = await db
        .insertInto("person")
        .values({
          login: "dup.api.b",
          full_name: "  duplicate   api person ",
          email: null,
          kind: "guest",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const adminRes = await call("GET", "/api/people/duplicates", "admin");
      expect(adminRes.status).toBe(200);
      const parsed = peopleDuplicatesResponseSchema.parse(adminRes.body);
      expect(parsed.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            leftPerson: expect.objectContaining({ id: Number(dupA.id), login: "dup.api.a" }),
            rightPerson: expect.objectContaining({ id: Number(dupB.id), login: "dup.api.b" }),
            reasons: ["same_full_name"],
            matchedEmails: [],
          }),
        ]),
      );
    });
  });

  it("includes sorted Keycloak directRoles with catalog flags on admin person card and omits when empty or non-admin", async () => {
    const kcId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;
    const glId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;

    const targetPerson = await db
      .insertInto("person")
      .values({
        login: "direct.roles.person",
        full_name: "Direct Roles Person",
        email: "direct.roles.person@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("entitlement")
      .values([
        {
          system_id: kcId,
          code: "kc-direct-roles-active",
          name: "KC Direct Roles Active",
          external_ref: {
            object: "/kc-direct-roles-active",
            realmRoles: ["app-viewer"],
            clientRoles: [{ client: "sample-app", role: "reader" }],
          },
        },
        {
          system_id: kcId,
          code: "kc-direct-roles-retired",
          name: "KC Direct Roles Retired",
          external_ref: {
            object: "/kc-direct-roles-retired",
            realmRoles: ["retired-role"],
          },
          retired_at: clock.now(),
        },
      ])
      .execute();

    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcId,
          external_id: "kc-direct-roles-sub",
          login: "direct.roles.person",
          person_id: targetPerson.id,
          created_by_dopusk: true,
        },
        {
          system_id: glId,
          external_id: "gl-direct-roles-42",
          login: "direct.roles.person",
          person_id: targetPerson.id,
          created_by_dopusk: false,
        },
      ])
      .execute();

    await db
      .insertInto("external_object")
      .values([
        {
          system_id: kcId,
          kind: "account",
          parent_external_id: "",
          external_id: "kc-direct-roles-sub",
          name: "Direct Roles Person",
          attrs: JSON.stringify({
            email: "direct.roles.person@example.com",
            directRoles: [
              "realm:outside-catalog",
              "client:sample-app:reader",
              "realm:retired-role",
              "realm:app-viewer",
            ],
          }),
          seen_at: clock.now(),
        },
        {
          system_id: glId,
          kind: "account",
          parent_external_id: "",
          external_id: "gl-direct-roles-42",
          name: "Direct Roles Person",
          attrs: JSON.stringify({ email: "direct.roles.person@example.com", directRoles: [] }),
          seen_at: clock.now(),
        },
      ])
      .execute();

    await setVisibility({ accessVisibility: "all", requestVisibility: "all" });

    const adminRes = await call("GET", `/api/people/${targetPerson.id}`, "admin");
    expect(adminRes.status).toBe(200);
    const adminCard = personCardSchema.parse(adminRes.body);
    const kcAccount = adminCard.accounts?.find((acc) => acc.system.code === "keycloak");
    const glAccount = adminCard.accounts?.find((acc) => acc.system.code === "gitlab");
    expect(kcAccount?.directRoles).toEqual([
      { role: "client:sample-app:reader", inCatalog: true },
      { role: "realm:app-viewer", inCatalog: true },
      { role: "realm:outside-catalog", inCatalog: false },
      { role: "realm:retired-role", inCatalog: false },
    ]);
    expect(glAccount).toBeDefined();
    expect(glAccount).not.toHaveProperty("directRoles");

    const userRes = await call("GET", `/api/people/${targetPerson.id}`, "bob");
    expect(userRes.status).toBe(200);
    const userCard = personCardSchema.parse(userRes.body);
    expect(userCard.accounts).toBeUndefined();
  });
});
