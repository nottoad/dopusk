import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, getConfigSecretValues, loadConfig } from "@dopusk/config";
import type { ExternalObject } from "@dopusk/connector-kit";
import {
  errorEnvelopeSchema,
  importGroupsApplyResponseSchema,
  importGroupsPreviewResponseSchema,
} from "@dopusk/contract";
import { type Actor, applySystemSnapshot } from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createCatalogImportHandlers } from "../src/catalog-import";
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
  DOPUSK_AUTH_SECRET: "api-catalog-import-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-catalog-import-oidc-secret-value",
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
      forbiddenRoles:
        clients:
          sample-app:
            - super-admin
      import:
        excludeGroups:
          - /import/excluded
    secrets:
      clientSecretEnv: KC_CATALOG_IMPORT_TEST_SECRET
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GL_CATALOG_IMPORT_TEST_SECRET
    reconcileCeiling: observe
notify:
  channels: []
`;

const EXCLUDED_PATH = "/import/excluded";
const FORBIDDEN_REALM_PATH = "/import/forbidden-realm";
const FORBIDDEN_CLIENT_PATH = "/import/forbidden-client";

interface SeedGroup {
  path: string;
  name: string;
  realmRoles: string[];
  clientRoles: { client: string; role: string }[];
  members: number;
}

const IMPORTABLE_GROUPS: SeedGroup[] = Array.from({ length: 30 }, (_, index) => {
  const number = String(index + 1).padStart(2, "0");
  return {
    path: `/import/group-${number}`,
    name: `Import Group ${number}`,
    realmRoles: [`role-${number}`],
    clientRoles: [{ client: "sample-app", role: "reader" }],
    members: (index % 5) + 1,
  };
});
const IMPORTABLE_PATHS = IMPORTABLE_GROUPS.map((group) => group.path);

const SPECIAL_GROUPS: SeedGroup[] = [
  {
    path: EXCLUDED_PATH,
    name: "Excluded Group",
    realmRoles: ["reader"],
    clientRoles: [],
    members: 1,
  },
  {
    path: FORBIDDEN_REALM_PATH,
    name: "Forbidden Realm Group",
    realmRoles: ["reader", "admin"],
    clientRoles: [],
    members: 1,
  },
  {
    path: FORBIDDEN_CLIENT_PATH,
    name: "Forbidden Client Group",
    realmRoles: [],
    clientRoles: [{ client: "sample-app", role: "super-admin" }],
    members: 1,
  },
];

describe("Catalog group import HTTP API (/api/admin/catalog/import/*)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let app: ApiApp;
  let config: AppConfig;
  const clock = new ManualClock("2026-09-01T09:00:00.000Z");

  let adminPersonId: number;
  let ownerPersonId: number;
  let userPersonId: number;
  let keycloakSystemId: string;
  let actors: Record<string, Actor>;

  const resolveActor = async (request: Request): Promise<Actor | null> =>
    actors[request.headers.get("x-test-actor") ?? ""] ?? null;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    // Loaded in profile: "api" with no connector secret env vars set.
    config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
    await syncTargetSystems(db, config.systems);
    keycloakSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = (login: string, fullName: string, email: string) =>
      db
        .insertInto("person")
        .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
        .returning("id")
        .executeTakeFirstOrThrow();

    const admin = await insertPerson("import.admin", "Import Admin", "import.admin@example.com");
    const owner = await insertPerson("import.owner", "Import Owner", "import.owner@example.com");
    const user = await insertPerson("import.user", "Import User", "import.user@example.com");
    adminPersonId = Number(admin.id);
    ownerPersonId = Number(owner.id);
    userPersonId = Number(user.id);

    actors = {
      admin: {
        kind: "user",
        userId: "import-admin",
        personId: adminPersonId,
        login: "import.admin",
        role: "admin",
        locale: "en",
      },
      owner: {
        kind: "user",
        userId: "import-owner",
        personId: ownerPersonId,
        login: "import.owner",
        role: "user",
        locale: "en",
      },
      user: {
        kind: "user",
        userId: "import-user",
        personId: userPersonId,
        login: "import.user",
        role: "user",
        locale: "en",
      },
    };

    // An idle boss and no connector secrets: the import only reads the snapshot and writes the DB.
    app = createTestApp({
      boss: createIdleBoss(),
      config,
      db,
      clock,
      resolveActor,
      handlers: createCatalogImportHandlers({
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

  async function seedSnapshot(
    groups: readonly SeedGroup[],
    roles: readonly ExternalObject[] = [],
  ): Promise<void> {
    const objects: ExternalObject[] = [
      ...groups.map(
        (group): ExternalObject => ({
          kind: "group",
          externalId: group.path,
          name: group.name,
          attrs: {
            path: group.path,
            realmRoles: group.realmRoles,
            clientRoles: group.clientRoles,
          },
        }),
      ),
      ...roles,
    ];
    const membersByGroup = new Map(
      groups.map((group) => [
        group.path,
        Array.from({ length: group.members }, (_, index) => ({
          account: { externalId: `import-user-${index + 1}`, login: `import.user${index + 1}` },
          attrs: {},
        })),
      ]),
    );
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects,
      membersByGroup,
      clock,
    });
  }

  async function loadEntitlements(): Promise<
    Array<{
      id: string;
      code: string;
      name: string;
      revision: number;
      external_ref: unknown;
      is_requestable: boolean;
      reconcile_mode: string;
      term_policy: string;
      approval_class: string;
      retired_at: Date | null;
    }>
  > {
    return db
      .selectFrom("entitlement")
      .select([
        "id",
        "code",
        "name",
        "revision",
        "external_ref",
        "is_requestable",
        "reconcile_mode",
        "term_policy",
        "approval_class",
        "retired_at",
      ])
      .where("system_id", "=", keycloakSystemId)
      .orderBy("id", "asc")
      .execute();
  }

  it("requires an admin and a supported system", async () => {
    const applyBody = { system: "keycloak", paths: IMPORTABLE_PATHS };
    for (const [method, path, body] of [
      ["GET", "/api/admin/catalog/import/preview?system=keycloak", undefined],
      ["POST", "/api/admin/catalog/import/apply", applyBody],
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

    const unknown = await call("GET", "/api/admin/catalog/import/preview?system=unknown", "admin");
    expect(unknown.status).toBe(404);
    expect(errorEnvelopeSchema.parse(unknown.body).code).toBe("not_found");

    const unsupported = await call(
      "GET",
      "/api/admin/catalog/import/preview?system=gitlab",
      "admin",
    );
    expect(unsupported.status).toBe(422);
    expect(errorEnvelopeSchema.parse(unsupported.body).code).toBe("validation");

    expect(config.secrets.connectors).toEqual({});
  });

  it("flags a missing snapshot instead of listing groups", async () => {
    const res = await call("GET", "/api/admin/catalog/import/preview?system=keycloak", "admin");
    expect(res.status).toBe(200);
    expect(importGroupsPreviewResponseSchema.parse(res.body)).toEqual({
      system: "keycloak",
      snapshotAt: null,
      snapshotMissing: true,
      groups: [],
    });
  });

  it("previews new, existing, excluded and not importable groups from the snapshot without writing", async () => {
    await seedSnapshot([...IMPORTABLE_GROUPS, ...SPECIAL_GROUPS]);

    const res = await call("GET", "/api/admin/catalog/import/preview?system=keycloak", "admin");
    expect(res.status).toBe(200);
    const preview = importGroupsPreviewResponseSchema.parse(res.body);
    expect(preview.system).toBe("keycloak");
    expect(preview.snapshotMissing).toBe(false);
    expect(preview.snapshotAt).toBe("2026-09-01T09:00:00.000Z");
    expect(preview.groups).toHaveLength(33);

    const byPath = new Map(preview.groups.map((group) => [group.path, group]));
    for (const group of IMPORTABLE_GROUPS) {
      expect(byPath.get(group.path)).toEqual({
        path: group.path,
        name: group.name,
        state: "new",
        roles: [`role-${group.path.slice(-2)}`, "sample-app:reader"],
        members: group.members,
      });
    }
    expect(byPath.get(EXCLUDED_PATH)).toMatchObject({ state: "excluded" });
    expect(byPath.get(FORBIDDEN_REALM_PATH)).toMatchObject({
      state: "new",
      roles: ["reader", "admin"],
      skipReason: "forbidden_role",
    });
    expect(byPath.get(FORBIDDEN_CLIENT_PATH)).toMatchObject({
      state: "new",
      roles: ["sample-app:super-admin"],
      skipReason: "forbidden_role",
    });

    expect(await loadEntitlements()).toHaveLength(0);
  });

  it("applies drafts with group roles in one request, enqueues nothing and audits each access", async () => {
    const paths = [...IMPORTABLE_PATHS, EXCLUDED_PATH, FORBIDDEN_REALM_PATH, FORBIDDEN_CLIENT_PATH];
    const res = await call("POST", "/api/admin/catalog/import/apply", "admin", {
      system: "keycloak",
      paths,
    });
    expect(res.status).toBe(200);
    expect(importGroupsApplyResponseSchema.parse(res.body)).toEqual({
      created: 30,
      skipped: 3,
      disappeared: [],
    });

    const rows = await loadEntitlements();
    expect(rows).toHaveLength(30);
    expect(new Set(rows.map((row) => row.code)).size).toBe(30);
    for (const [index, group] of IMPORTABLE_GROUPS.entries()) {
      const row = rows[index];
      expect(row).toMatchObject({
        code: `import-group-${String(index + 1).padStart(2, "0")}`,
        name: group.name,
        revision: 1,
        external_ref: {
          object: group.path,
          realmRoles: group.realmRoles,
          clientRoles: group.clientRoles,
        },
        is_requestable: false,
        reconcile_mode: "off",
        term_policy: "class",
        approval_class: "standard",
        retired_at: null,
      });
    }

    const [tasks, owners, events] = await Promise.all([
      db.selectFrom("outbox_task").select("id").execute(),
      db.selectFrom("entitlement_owner").select("entitlement_id").execute(),
      db
        .selectFrom("audit_event")
        .select(["action", "object_type", "object_id", "correlation_id", "details"])
        .orderBy("id", "asc")
        .execute(),
    ]);
    expect(tasks).toHaveLength(0);
    expect(owners).toHaveLength(0);
    expect(events).toHaveLength(31);
    expect(new Set(events.map((event) => event.correlation_id)).size).toBe(1);
    expect(events.every((event) => event.action === "import.applied")).toBe(true);

    const accessEvents = events.filter((event) => event.object_type === "entitlement");
    expect(accessEvents).toHaveLength(30);
    expect(accessEvents.map((event) => event.object_id)).toEqual(rows.map((row) => row.id));
    expect(accessEvents[0]?.details).toMatchObject({
      system: "keycloak",
      path: "/import/group-01",
      name: "Import Group 01",
      code: "import-group-01",
    });
    expect(events.find((event) => event.object_type === "target_system")?.details).toMatchObject({
      created: 30,
      skipped: 3,
      disappeared: [],
    });

    const preview = importGroupsPreviewResponseSchema.parse(
      (await call("GET", "/api/admin/catalog/import/preview?system=keycloak", "admin")).body,
    );
    const states = new Map(preview.groups.map((group) => [group.path, group.state]));
    expect(states.get(EXCLUDED_PATH)).toBe("excluded");
    expect(states.get(FORBIDDEN_REALM_PATH)).toBe("new");
    expect(states.get(FORBIDDEN_CLIENT_PATH)).toBe("new");
    expect(preview.groups.filter((group) => group.state === "exists").map((g) => g.path)).toEqual(
      IMPORTABLE_PATHS,
    );
  });

  it("re-imports without duplicates and keeps the name and owners the admin set", async () => {
    const before = await loadEntitlements();
    const edited = before[0];
    if (!edited) throw new Error("expected imported drafts");
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("entitlement")
        .set({ name: "Renamed by admin", revision: 2 })
        .where("id", "=", edited.id)
        .execute();
      await trx
        .insertInto("entitlement_owner")
        .values({ entitlement_id: edited.id, person_id: String(ownerPersonId) })
        .execute();
    });

    const paths = [...IMPORTABLE_PATHS, EXCLUDED_PATH, FORBIDDEN_REALM_PATH, FORBIDDEN_CLIENT_PATH];
    const res = await call("POST", "/api/admin/catalog/import/apply", "admin", {
      system: "keycloak",
      paths,
    });
    expect(res.status).toBe(200);
    expect(importGroupsApplyResponseSchema.parse(res.body)).toEqual({
      created: 0,
      skipped: 33,
      disappeared: [],
    });

    const after = await loadEntitlements();
    expect(after).toHaveLength(30);
    expect(after[0]).toMatchObject({ id: edited.id, name: "Renamed by admin", revision: 2 });
    const owners = await db
      .selectFrom("entitlement_owner")
      .select("person_id")
      .where("entitlement_id", "=", edited.id)
      .execute();
    expect(owners.map((row) => row.person_id)).toEqual([String(ownerPersonId)]);
  });

  it("reports selected groups that disappeared from the snapshot", async () => {
    const removed = IMPORTABLE_PATHS[29];
    if (!removed) throw new Error("expected a group to remove");
    await seedSnapshot([
      ...IMPORTABLE_GROUPS.filter((group) => group.path !== removed),
      ...SPECIAL_GROUPS,
    ]);

    const res = await call("POST", "/api/admin/catalog/import/apply", "admin", {
      system: "keycloak",
      paths: [...IMPORTABLE_PATHS, EXCLUDED_PATH, FORBIDDEN_REALM_PATH, FORBIDDEN_CLIENT_PATH],
    });
    expect(res.status).toBe(200);
    expect(importGroupsApplyResponseSchema.parse(res.body)).toEqual({
      created: 0,
      skipped: 32,
      disappeared: [removed],
    });
    expect(await loadEntitlements()).toHaveLength(30);
  });

  it("skips groups whose role contains a forbidden role, as marked in the snapshot", async () => {
    const composite = (name: string, forbidden: boolean): ExternalObject => ({
      kind: "role",
      externalId: `realm:${name}`,
      name,
      attrs: { scope: "realm", role: name, composite: true, forbidden },
    });
    const groups: SeedGroup[] = [
      {
        path: "/import/composite-forbidden",
        name: "Composite Forbidden",
        realmRoles: ["composite-mgmt"],
        clientRoles: [],
        members: 1,
      },
      {
        path: "/import/composite-benign",
        name: "Composite Benign",
        realmRoles: ["composite-benign"],
        clientRoles: [],
        members: 1,
      },
    ];
    await seedSnapshot(groups, [
      composite("composite-mgmt", true),
      composite("composite-benign", false),
    ]);

    const preview = importGroupsPreviewResponseSchema.parse(
      (await call("GET", "/api/admin/catalog/import/preview?system=keycloak", "admin")).body,
    );
    const byPath = new Map(preview.groups.map((group) => [group.path, group]));
    expect(byPath.get("/import/composite-forbidden")).toMatchObject({
      state: "new",
      skipReason: "forbidden_role",
    });
    expect(byPath.get("/import/composite-benign")?.skipReason).toBeUndefined();

    const res = await call("POST", "/api/admin/catalog/import/apply", "admin", {
      system: "keycloak",
      paths: groups.map((group) => group.path),
    });
    expect(res.status).toBe(200);
    expect(importGroupsApplyResponseSchema.parse(res.body)).toEqual({
      created: 1,
      skipped: 1,
      disappeared: [],
    });
    expect(await loadEntitlements()).toHaveLength(31);
  });

  it("skips a group whose role is a forbidden one once its name is canonical, keeping the case", async () => {
    const role = (externalId: string, forbidden: boolean): ExternalObject => ({
      kind: "role",
      externalId,
      name: externalId,
      attrs: { forbidden },
    });
    const group = (
      path: string,
      realmRoles: string[],
      clientRoles: SeedGroup["clientRoles"] = [],
    ): SeedGroup => ({ path, name: path.slice(1), realmRoles, clientRoles, members: 1 });
    const forbiddenGroups = [
      group("/canon/padded-realm-role", [" canon-mgmt "]),
      group("/canon/padded-client-role", [], [{ client: "sample-app", role: " canon-writer " }]),
      group("/canon/padded-client", [], [{ client: " sample-app ", role: "canon-writer" }]),
    ];
    const benign = group("/canon/benign", [" canon-reader ", "Canon-Mgmt"]);
    // A benign role padded with spaces next to the forbidden role of the same canonical name.
    await seedSnapshot(
      [...forbiddenGroups, benign],
      [
        role("realm: canon-mgmt ", false),
        role("realm:canon-mgmt", true),
        role("client:sample-app: canon-writer ", false),
        role("client:sample-app:canon-writer", true),
        role("realm: canon-reader ", false),
        role("realm:Canon-Mgmt", false),
      ],
    );

    const preview = importGroupsPreviewResponseSchema.parse(
      (await call("GET", "/api/admin/catalog/import/preview?system=keycloak", "admin")).body,
    );
    const byPath = new Map(preview.groups.map((item) => [item.path, item]));
    for (const { path } of forbiddenGroups) {
      expect(byPath.get(path)).toMatchObject({ state: "new", skipReason: "forbidden_role" });
    }
    expect(byPath.get(benign.path)?.skipReason).toBeUndefined();

    const res = await call("POST", "/api/admin/catalog/import/apply", "admin", {
      system: "keycloak",
      paths: [...forbiddenGroups, benign].map((item) => item.path),
    });
    expect(res.status).toBe(200);
    expect(importGroupsApplyResponseSchema.parse(res.body)).toEqual({
      created: 1,
      skipped: 3,
      disappeared: [],
    });
    const imported = (await loadEntitlements()).filter((row) =>
      JSON.stringify(row.external_ref).includes('"/canon/'),
    );
    expect(imported.map((row) => row.external_ref)).toEqual([
      { object: benign.path, realmRoles: ["canon-reader", "Canon-Mgmt"] },
    ]);
  });

  it("skips a group whose role is forbidden in a snapshot that keeps role names as Keycloak spells them", async () => {
    // Snapshots taken before role names were canonical keyed and described roles by the names
    // exactly as Keycloak spells them, spaces included.
    const spelledRole = (role: string, forbidden: boolean, client?: string): ExternalObject => ({
      kind: "role",
      externalId: client === undefined ? `realm:${role}` : `client:${client}:${role}`,
      name: client === undefined ? role : `${client}:${role}`,
      attrs: {
        ...(client === undefined ? { scope: "realm" } : { scope: "client", client }),
        role,
        composite: true,
        forbidden,
      },
    });
    const group = (
      path: string,
      realmRoles: string[],
      clientRoles: SeedGroup["clientRoles"] = [],
    ): SeedGroup => ({ path, name: path.slice(1), realmRoles, clientRoles, members: 1 });
    const forbiddenGroups = [
      group("/spelled/realm-role", ["sp-mgmt"]),
      group("/spelled/padded-realm-role", [" sp-mgmt "]),
      group("/spelled/client-role", [], [{ client: "sample-app", role: "sp-writer" }]),
      group("/spelled/padded-client", [], [{ client: "sample-app", role: "sp-admin" }]),
      group("/spelled/forbidden-canonical", [" sp-ops "]),
    ];
    const benign = group("/spelled/benign", ["Sp-Mgmt"]);
    await seedSnapshot(
      [...forbiddenGroups, benign],
      [
        spelledRole(" sp-mgmt ", true),
        spelledRole("sp-mgmt", false),
        spelledRole(" sp-writer ", true, "sample-app"),
        spelledRole("sp-writer", false, "sample-app"),
        spelledRole("sp-admin", true, " sample-app "),
        spelledRole("sp-admin", false, "sample-app"),
        spelledRole(" sp-ops ", false),
        spelledRole("sp-ops", true),
      ],
    );

    const preview = importGroupsPreviewResponseSchema.parse(
      (await call("GET", "/api/admin/catalog/import/preview?system=keycloak", "admin")).body,
    );
    const byPath = new Map(preview.groups.map((item) => [item.path, item]));
    for (const { path } of forbiddenGroups) {
      expect(byPath.get(path)).toMatchObject({ state: "new", skipReason: "forbidden_role" });
    }
    expect(byPath.get(benign.path)?.skipReason).toBeUndefined();

    const res = await call("POST", "/api/admin/catalog/import/apply", "admin", {
      system: "keycloak",
      paths: [...forbiddenGroups, benign].map((item) => item.path),
    });
    expect(res.status).toBe(200);
    expect(importGroupsApplyResponseSchema.parse(res.body)).toEqual({
      created: 1,
      skipped: 5,
      disappeared: [],
    });
    const imported = (await loadEntitlements()).filter((row) =>
      JSON.stringify(row.external_ref).includes('"/spelled/'),
    );
    expect(imported.map((row) => row.external_ref)).toEqual([
      { object: benign.path, realmRoles: ["Sp-Mgmt"] },
    ]);
  });
});
