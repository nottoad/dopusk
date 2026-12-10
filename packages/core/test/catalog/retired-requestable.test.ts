import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type CatalogOptions,
  getCatalogItem,
  getEntitlementDetail,
  listAdminCatalog,
  listCatalog,
  type OutboxService,
  restoreEntitlement,
  retireEntitlement,
  type UserActor,
  updateEntitlement,
} from "../../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "core-catalog-retired-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "core-catalog-retired-oidc-secret-value",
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
      clientSecret: KC_CORE_RETIRED_SECRET
    reconcileCeiling: observe
`;

function codes(page: { items: { code: string }[] }): string[] {
  return page.items.map((item) => item.code).sort();
}

describe("a retired catalog item is closed for requests", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let options: CatalogOptions;
  let admin: UserActor;
  let user: UserActor;
  let openedId: number;
  let openedRevision: number;
  const clock = new ManualClock("2026-08-01T10:00:00.000Z");
  const unusedOutbox: OutboxService = {
    enqueue: async () => {
      throw new Error("Retiring, editing and restoring an item must not enqueue a task");
    },
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    options = {
      clock,
      config: loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML }),
      schemas: {},
      outbox: unusedOutbox,
      notify: async () => {},
    };

    const system = await db
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();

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
        userId: `core-retired-${login}`,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    };
    admin = await seedActor("retired.admin", "admin");
    user = await seedActor("retired.user", "user");

    // "opened" was opened for requests with reconciliation left off, so it is not a draft.
    const seeds = [
      ["opened", true, "off"],
      ["other", true, "observe"],
      ["closed", false, "observe"],
      ["draft", false, "off"],
    ] as const;
    for (const [code, is_requestable, reconcile_mode] of seeds) {
      const row = await db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code,
          name: code,
          external_ref: { object: `/${code}` },
          approval_class: "standard",
          is_requestable,
          reconcile_mode,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (code === "opened") {
        openedId = Number(row.id);
      }
    }
    openedRevision = 1;
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("reads isRequestable as false in every catalog view once retired", async () => {
    expect((await getCatalogItem(db, user, openedId, options)).isRequestable).toBe(true);
    expect(codes(await listCatalog(db, user, {}))).toEqual(["opened", "other"]);

    const retired = await retireEntitlement(db, admin, openedId, { revision: 1 }, options);
    openedRevision = retired.revision;
    expect(retired).toMatchObject({
      id: openedId,
      isRequestable: false,
      draft: false,
      retired: true,
    });

    expect(await getEntitlementDetail(db, admin, openedId, options)).toMatchObject({
      isRequestable: false,
      draft: false,
      retired: true,
    });
    expect(await getCatalogItem(db, user, openedId, options)).toMatchObject({
      isRequestable: false,
      draft: false,
      retired: true,
    });
    expect((await listAdminCatalog(db, admin, { q: "opened" }, options)).items).toMatchObject([
      { id: openedId, isRequestable: false, draft: false, retired: true },
    ]);
    expect(codes(await listCatalog(db, user, {}))).toEqual(["other"]);
  }, 60_000);

  it("applies the requestable filter by the same rule and keeps drafts apart", async () => {
    expect(codes(await listAdminCatalog(db, admin, { requestable: true }, options))).toEqual([
      "other",
    ]);
    expect(codes(await listAdminCatalog(db, admin, { requestable: false }, options))).toEqual([
      "closed",
      "draft",
      "opened",
    ]);
    expect(codes(await listAdminCatalog(db, admin, { draft: true }, options))).toEqual(["draft"]);
    expect(
      codes(await listAdminCatalog(db, admin, { draft: false, requestable: false }, options)),
    ).toEqual(["closed", "opened"]);
  }, 60_000);

  it("keeps the stored flag while retired and restores the item as requestable", async () => {
    const renamed = await updateEntitlement(
      db,
      admin,
      openedId,
      { revision: openedRevision, name: "Renamed", isRequestable: false },
      options,
    );
    expect(renamed).toMatchObject({ name: "Renamed", isRequestable: false, retired: true });
    if ("requestId" in renamed) throw new Error("Unexpected pending request");

    const restored = await restoreEntitlement(
      db,
      admin,
      openedId,
      { revision: renamed.revision },
      options,
    );
    expect(restored).toMatchObject({
      name: "Renamed",
      isRequestable: true,
      draft: false,
      retired: false,
    });

    expect(codes(await listAdminCatalog(db, admin, { requestable: true }, options))).toEqual([
      "opened",
      "other",
    ]);
    expect(codes(await listCatalog(db, user, {}))).toEqual(["opened", "other"]);
    expect((await getCatalogItem(db, user, openedId, options)).isRequestable).toBe(true);
  }, 60_000);
});
