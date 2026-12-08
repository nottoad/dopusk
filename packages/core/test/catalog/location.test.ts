import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { type CatalogReadOptions, resolveCatalogLocation } from "../../src/catalog/read";
import { getCatalogItem, listAdminCatalog, listCatalog, type UserActor } from "../../src/index";

describe("resolveCatalogLocation", () => {
  it("formats GitLab groups and projects from external_ref and snapshot fullPath", () => {
    expect(resolveCatalogLocation("gitlab", { object: "group:data/backend" })).toEqual({
      kind: "group",
      path: "data / backend",
    });
    expect(
      resolveCatalogLocation(
        "gitlab",
        { object: "project:devops/images/keycloak" },
        { gitlabKind: "project", fullPath: "DevOps/Images/Keycloak" },
      ),
    ).toEqual({
      kind: "project",
      path: "DevOps / Images / Keycloak",
    });
    expect(resolveCatalogLocation("gitlab", { object: "group:platform" })).toEqual({
      kind: "group",
      path: "platform",
    });
  });

  it("formats Keycloak group paths and role references", () => {
    expect(resolveCatalogLocation("keycloak", { object: "/org/team" })).toEqual({
      kind: "group",
      path: "org / team",
    });
    expect(
      resolveCatalogLocation(
        "keycloak",
        { object: "/platform/grafana" },
        { path: "/Platform/Grafana" },
      ),
    ).toEqual({
      kind: "group",
      path: "Platform / Grafana",
    });
    expect(resolveCatalogLocation("keycloak", { object: "role:auditor" })).toEqual({
      kind: "role",
      path: "auditor",
    });
    expect(resolveCatalogLocation("keycloak", { object: "client:grafana:editor" })).toEqual({
      kind: "role",
      path: "grafana / editor",
    });
  });

  it("formats GitHub teams, repositories, and organizations", () => {
    expect(resolveCatalogLocation("github", { object: "team:acme/backend" })).toEqual({
      kind: "team",
      path: "acme / backend",
    });
    expect(resolveCatalogLocation("github", { object: "repo:acme/api" })).toEqual({
      kind: "repo",
      path: "acme / api",
    });
    expect(resolveCatalogLocation("github", { object: "acme/web" })).toEqual({
      kind: "repo",
      path: "acme / web",
    });
    expect(resolveCatalogLocation("github", { object: "org:acme" })).toEqual({
      path: "acme",
    });
  });

  it("formats PostgreSQL group roles honestly without inventing db/schema", () => {
    expect(resolveCatalogLocation("postgres", { object: "analytics_ro" })).toEqual({
      kind: "role",
      path: "analytics_ro",
    });
  });

  it("formats Google Workspace, Tailscale, Kubernetes, SSH CA, and VPN targets", () => {
    expect(resolveCatalogLocation("google-workspace", { object: "group:eng@example.com" })).toEqual(
      {
        kind: "group",
        path: "eng@example.com",
      },
    );
    expect(resolveCatalogLocation("tailscale", { object: "group:devs" })).toEqual({
      kind: "group",
      path: "devs",
    });
    expect(resolveCatalogLocation("kubernetes", { object: "ns:payments" })).toEqual({
      path: "payments",
    });
    expect(resolveCatalogLocation("kubernetes", { object: "cluster" })).toEqual({
      path: "cluster",
    });
    expect(resolveCatalogLocation("ssh-ca", { object: "deploy" })).toEqual({
      path: "deploy",
    });
    expect(resolveCatalogLocation("vpn", { object: "office-wg" })).toEqual({
      path: "office-wg",
    });
  });

  it("omits location for empty values, control characters, or URLs with schemes", () => {
    expect(resolveCatalogLocation("gitlab", { object: "" })).toBeUndefined();
    expect(resolveCatalogLocation("gitlab", null)).toBeUndefined();
    expect(
      resolveCatalogLocation("gitlab", {
        object: "group:https://user:pass@example.com/a/b",
      }),
    ).toBeUndefined();
    expect(resolveCatalogLocation("keycloak", { object: "/org/\u0007team" })).toBeUndefined();
  });
});

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "core-catalog-location-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "core-catalog-location-oidc-secret-value",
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
      clientSecret: KC_LOCATION_SECRET
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
    secrets:
      token: GL_LOCATION_SECRET
    reconcileCeiling: observe
  - code: analytics-db
    name: Analytics DB
    type: postgres
    connection:
      roles:
        - analytics_ro
    secrets:
      url: PG_LOCATION_SECRET
    reconcileCeiling: observe
`;

describe("catalog read endpoints populate location from external_ref and snapshots", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let options: CatalogReadOptions;
  let admin: UserActor;
  let user: UserActor;
  let gitlabProjectId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    options = {
      clock: new ManualClock("2026-08-01T10:00:00.000Z"),
      config: loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML }),
    };

    const [keycloak, gitlab, postgres] = await Promise.all([
      db
        .insertInto("target_system")
        .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow(),
      db
        .insertInto("target_system")
        .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 2 })
        .returning("id")
        .executeTakeFirstOrThrow(),
      db
        .insertInto("target_system")
        .values({ code: "analytics-db", name: "Analytics DB", connector_type: "postgres", mark: 3 })
        .returning("id")
        .executeTakeFirstOrThrow(),
    ]);

    const seedActor = async (login: string, role: "admin" | "user"): Promise<UserActor> => {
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
        userId: `core-location-${login}`,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    };
    admin = await seedActor("location.admin", "admin");
    user = await seedActor("location.user", "user");

    await db
      .insertInto("external_object")
      .values({
        system_id: gitlab.id,
        kind: "group",
        external_id: "project:devops/images/keycloak",
        parent_external_id: "",
        name: "keycloak",
        attrs: { gitlabKind: "project", fullPath: "DevOps/Images/Keycloak" },
      })
      .execute();

    const projectRow = await db
      .insertInto("entitlement")
      .values({
        system_id: gitlab.id,
        code: "project-devops-images-keycloak",
        name: "Keycloak Image",
        external_ref: { object: "project:devops/images/keycloak", level: "developer" },
        approval_class: "standard",
        is_requestable: true,
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    gitlabProjectId = Number(projectRow.id);

    await db
      .insertInto("entitlement")
      .values([
        {
          system_id: gitlab.id,
          code: "group-data-backend",
          name: "Backend Group",
          external_ref: { object: "group:data/backend", level: "developer" },
          approval_class: "standard",
          is_requestable: true,
          reconcile_mode: "observe",
        },
        {
          system_id: keycloak.id,
          code: "org-team",
          name: "Team Access",
          external_ref: { object: "/org/team" },
          approval_class: "standard",
          is_requestable: true,
          reconcile_mode: "observe",
        },
        {
          system_id: postgres.id,
          code: "analytics-ro",
          name: "Analytics Read-Only",
          external_ref: { object: "analytics_ro" },
          approval_class: "standard",
          is_requestable: true,
          reconcile_mode: "observe",
        },
      ])
      .execute();
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("populates location in listCatalog, getCatalogItem, and listAdminCatalog", async () => {
    const listed = await listCatalog(db, user, {}, options);
    const byCode = new Map(listed.items.map((item) => [item.code, item.location]));

    expect(byCode.get("project-devops-images-keycloak")).toEqual({
      kind: "project",
      path: "DevOps / Images / Keycloak",
    });
    expect(byCode.get("group-data-backend")).toEqual({
      kind: "group",
      path: "data / backend",
    });
    expect(byCode.get("org-team")).toEqual({
      kind: "group",
      path: "org / team",
    });
    expect(byCode.get("analytics-ro")).toEqual({
      kind: "role",
      path: "analytics_ro",
    });

    const detail = await getCatalogItem(db, user, gitlabProjectId, options);
    expect(detail.location).toEqual({
      kind: "project",
      path: "DevOps / Images / Keycloak",
    });

    const adminListed = await listAdminCatalog(db, admin, {}, options);
    const adminProject = adminListed.items.find(
      (item) => item.code === "project-devops-images-keycloak",
    );
    expect(adminProject?.location).toEqual({
      kind: "project",
      path: "DevOps / Images / Keycloak",
    });
  }, 60_000);
});
