import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { ExternalObject } from "@dopusk/connector-kit";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  type Actor,
  applyPeopleImport,
  applySystemSnapshot,
  evaluateOidcSignIn,
  previewPeopleImport,
} from "../../src/index";

const clock = new ManualClock("2026-12-10T00:00:00Z");
const admin: Actor = {
  kind: "user",
  userId: "people-admin",
  personId: 1,
  login: "admin",
  role: "admin",
  locale: "en",
};
const yaml = `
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
    - id: keycloak-bound
      name: Keycloak bound
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: keycloak
    - id: gitlab
      name: GitLab
      type: oidc
      issuer: https://git.example.com
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: gitlab
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
      import:
        excludeAccounts: [excluded]
        serviceAccounts: [service]
        legacyAccounts: [legacy]
        externalAccounts: [guest]
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
`;

describe("people import from a snapshot", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let config: AppConfig;
  let systemId: string;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "people-import-test-secret-32-characters",
        DOPUSK_OIDC_CLIENT_SECRET: "people-import-test-oidc-secret",
      },
      { profile: "api", yaml },
    );
    await syncTargetSystems(db, config.systems);
    systemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function snapshot(
    entries: Array<{ id: string; login: string; attrs?: Record<string, unknown> }>,
  ) {
    const objects: ExternalObject[] = entries.map((entry) => ({
      kind: "account",
      externalId: entry.id,
      name: entry.login,
      attrs: { login: entry.login, enabled: true, ...entry.attrs },
    }));
    await applySystemSnapshot(db, {
      systemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects,
      membersByGroup: new Map(),
      clock,
    });
  }

  it("creates eligible active people without grants, tasks or notifications", async () => {
    await snapshot([
      {
        id: "normal",
        login: "normal",
        attrs: { email: "normal@example.com", emailVerified: false },
      },
      { id: "service", login: "service" },
      { id: "legacy", login: "legacy" },
      { id: "guest", login: "guest" },
      { id: "disabled", login: "disabled", attrs: { enabled: false } },
      { id: "bot", login: "bot", attrs: { bot: true } },
      { id: "token", login: "token", attrs: { tokenAccount: true } },
      { id: "excluded", login: "excluded" },
      { id: "external", login: "external", attrs: { external: true } },
      { id: "pending", login: "pending", attrs: { state: "pending" } },
      { id: "signed", login: "signed" },
      { id: "already-linked", login: "already-linked" },
    ]);
    const signedPerson = await db
      .insertInto("person")
      .values({ login: "signed-holder", full_name: "Signed holder", kind: "employee" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("auth_user")
      .values({
        id: "signed-user",
        name: "Signed holder",
        email: "signed-holder@example.com",
        locale: "en",
        person_id: signedPerson.id,
      })
      .execute();
    await db
      .insertInto("auth_account")
      .values({
        id: "signed-account",
        user_id: "signed-user",
        provider_id: "keycloak",
        account_id: "signed",
      })
      .execute();
    await db
      .updateTable("external_account")
      .set({ person_id: signedPerson.id })
      .where("system_id", "=", systemId)
      .where("external_id", "=", "already-linked")
      .execute();
    const counts = async () =>
      Promise.all(
        ["entitlement", "access_grant", "notification", "outbox_task"].map(async (table) => {
          const { rows } = await sql<{
            count: string;
          }>`SELECT count(*)::text AS count FROM ${sql.table(table)}`.execute(db);
          return rows[0]?.count;
        }),
      );
    const before = await counts();
    const preview = await previewPeopleImport(db, admin, "keycloak", { config, clock });
    expect(preview.candidates.map((row) => row.externalId).sort()).toEqual([
      "guest",
      "legacy",
      "normal",
      "service",
    ]);
    expect(preview.skipped.map((row) => row.reason).sort()).toEqual([
      "bot",
      "disabled",
      "excluded",
      "external_member",
      "pending",
      "signed_in",
      "token_account",
    ]);
    const result = await applyPeopleImport(
      db,
      admin,
      { system: "keycloak", externalIds: preview.candidates.map((row) => row.externalId) },
      { config, clock },
    );
    expect(result).toEqual({ created: 4, linked: 0, skipped: [] });
    const people = await db
      .selectFrom("person")
      .select(["login", "kind", "status", "email"])
      .where("login", "in", ["normal", "service", "legacy", "guest"])
      .execute();
    expect(Object.fromEntries(people.map((p) => [p.login, [p.kind, p.status, p.email]]))).toEqual({
      normal: ["employee", "active", null],
      service: ["service", "active", null],
      legacy: ["legacy", "active", null],
      guest: ["guest", "active", null],
    });
    expect(await counts()).toEqual(before);
  });

  it("holds a duplicate login until confirmed, and skips an account linked since preview", async () => {
    const existing = await db
      .insertInto("person")
      .values({ login: "collision", full_name: "Collision", kind: "employee", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await snapshot([
      { id: "dupe", login: "collision" },
      { id: "race", login: "race" },
    ]);
    const preview = await previewPeopleImport(db, admin, "keycloak", { config, clock });
    expect(preview.candidates.find((row) => row.externalId === "dupe")?.state).toBe(
      "possible_duplicate",
    );
    await db
      .updateTable("external_account")
      .set({ person_id: existing.id })
      .where("system_id", "=", systemId)
      .where("external_id", "=", "race")
      .execute();
    const first = await applyPeopleImport(
      db,
      admin,
      { system: "keycloak", externalIds: ["dupe", "race"] },
      { config, clock },
    );
    expect(first).toMatchObject({ created: 0, linked: 0 });
    expect(first.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ externalId: "dupe", reason: "possible_duplicate" }),
        expect.objectContaining({ externalId: "race", reason: "linked_meanwhile" }),
      ]),
    );
    const second = await applyPeopleImport(
      db,
      admin,
      { system: "keycloak", externalIds: ["dupe"], createPossibleDuplicates: true },
      { config, clock },
    );
    expect(second.created).toBe(1);
    expect(
      await db.selectFrom("person").select("id").where("login", "=", "race").execute(),
    ).toHaveLength(0);
    expect(
      await db.selectFrom("person").select("id").where("login", "=", "collision-2").execute(),
    ).toHaveLength(1);
  });

  it("creates a legacy person when an email owner already has an account in the source system", async () => {
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    await applySystemSnapshot(db, {
      systemId: system.id,
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "account",
          externalId: "second-account",
          name: "second-account",
          attrs: { login: "second-account", email: "same@example.com", enabled: true },
        },
      ],
      membersByGroup: new Map(),
      clock,
    });
    const owner = await db
      .insertInto("person")
      .values({
        login: "email-owner",
        full_name: "Email owner",
        email: "same@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({
        system_id: system.id,
        external_id: "first-account",
        login: "first-account",
        person_id: owner.id,
      })
      .execute();
    const preview = await previewPeopleImport(db, admin, "gitlab", { config, clock });
    expect(preview.candidates).toContainEqual(
      expect.objectContaining({ externalId: "second-account", state: "create", kind: "legacy" }),
    );
    const result = await applyPeopleImport(
      db,
      admin,
      { system: "gitlab", externalIds: ["second-account"] },
      { config, clock },
    );
    expect(result.created).toBe(1);
    expect(
      await db
        .selectFrom("person")
        .select(["kind", "email"])
        .where("login", "=", "second-account")
        .executeTakeFirstOrThrow(),
    ).toEqual({ kind: "legacy", email: "same@example.com" });
  });

  it("does not leave a person behind when the account update affects no rows", async () => {
    await snapshot([{ id: "update-refused", login: "update-refused" }]);
    await sql`CREATE FUNCTION refuse_people_import_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.external_id = 'update-refused' THEN RETURN NULL; END IF;
        RETURN NEW;
      END
    $$`.execute(tdb.ownerDb);
    await sql`CREATE TRIGGER refuse_people_import_update BEFORE UPDATE ON external_account
      FOR EACH ROW EXECUTE FUNCTION refuse_people_import_update()`.execute(tdb.ownerDb);
    try {
      const result = await applyPeopleImport(
        db,
        admin,
        { system: "keycloak", externalIds: ["update-refused"] },
        { config, clock },
      );
      expect(result).toEqual({
        created: 0,
        linked: 0,
        skipped: [
          { externalId: "update-refused", login: "update-refused", reason: "linked_meanwhile" },
        ],
      });
      expect(
        await db.selectFrom("person").select("id").where("login", "=", "update-refused").execute(),
      ).toHaveLength(0);
    } finally {
      await sql`DROP TRIGGER refuse_people_import_update ON external_account`.execute(tdb.ownerDb);
      await sql`DROP FUNCTION refuse_people_import_update()`.execute(tdb.ownerDb);
    }
  });

  it("matches and trusts accounts from another sign-in provider", async () => {
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    await applySystemSnapshot(db, {
      systemId: system.id,
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "account",
          externalId: "gl-linked",
          name: "gl-linked",
          attrs: { login: "gl-linked", email: "linked@example.com", enabled: true },
        },
        {
          kind: "account",
          externalId: "gl-created",
          name: "gl-created",
          attrs: { login: "gl-created", email: "created@example.com", enabled: true },
        },
        {
          kind: "account",
          externalId: "gl-disabled",
          name: "gl-disabled",
          attrs: { login: "gl-disabled", email: "disabled@example.com", enabled: true },
        },
        {
          kind: "account",
          externalId: "provider-collision",
          name: "gl-collision",
          attrs: { login: "gl-collision", email: "collision@example.com", enabled: true },
        },
      ],
      membersByGroup: new Map(),
      clock,
    });
    const existing = await db
      .insertInto("person")
      .values({
        login: "linked-person",
        full_name: "Linked person",
        email: "linked@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("auth_user")
      .values({
        id: "collision-user",
        name: "Linked person",
        email: "linked@example.com",
        locale: "en",
        person_id: existing.id,
      })
      .execute();
    await db
      .insertInto("auth_account")
      .values({
        id: "collision-auth-account",
        user_id: "collision-user",
        provider_id: "keycloak-bound",
        account_id: "provider-collision",
      })
      .execute();
    await db
      .insertInto("person")
      .values({
        login: "disabled-person",
        full_name: "Disabled person",
        email: "disabled@example.com",
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .execute();
    const preview = await previewPeopleImport(db, admin, "gitlab", { config, clock });
    expect(preview.candidates).toContainEqual(
      expect.objectContaining({
        externalId: "gl-linked",
        state: "link",
        person: expect.objectContaining({ id: Number(existing.id) }),
      }),
    );
    expect(preview.candidates).toContainEqual(
      expect.objectContaining({ externalId: "provider-collision", state: "create" }),
    );
    expect(preview.skipped).toContainEqual(
      expect.objectContaining({ externalId: "gl-disabled", reason: "disabled" }),
    );
    const result = await applyPeopleImport(
      db,
      admin,
      { system: "gitlab", externalIds: ["gl-linked", "gl-created"] },
      { config, clock },
    );
    expect(result).toEqual({ created: 1, linked: 1, skipped: [] });
    const accounts = await db
      .selectFrom("external_account")
      .select(["external_id", "person_id", "person_imported_at", "synced_email"])
      .where("system_id", "=", system.id)
      .where("external_id", "in", ["gl-linked", "gl-created"])
      .execute();
    const linked = accounts.find((row) => row.external_id === "gl-linked");
    const created = accounts.find((row) => row.external_id === "gl-created");
    if (!created?.person_id) throw new Error("Imported account is not linked");
    expect(linked).toMatchObject({ person_id: existing.id, person_imported_at: null });
    expect(created).toMatchObject({
      synced_email: "created@example.com",
      person_imported_at: clock.now(),
    });
    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "gl-created",
        email: "created@example.com",
        emailVerified: false,
        identitySystem: "gitlab",
        clock,
      }),
    ).toEqual({ allowed: true, matchedStep: "external_account", personId: created.person_id });
    const events = await db
      .selectFrom("audit_event")
      .select(["object_id", "details"])
      .where("action", "=", "person.imported")
      .where("object_id", "in", [existing.id, created.person_id])
      .execute();
    expect(events).toHaveLength(2);
    expect(events).toContainEqual(
      expect.objectContaining({
        object_id: existing.id,
        details: expect.objectContaining({
          outcome: "linked",
          personLogin: "linked-person",
          personName: "Linked person",
        }),
      }),
    );
  });

  it("records the verified identity email on a newly imported account", async () => {
    await snapshot([
      {
        id: "verified-import",
        login: "verified-import",
        attrs: { email: "verified@example.com", emailVerified: true },
      },
    ]);
    expect(
      (
        await applyPeopleImport(
          db,
          admin,
          { system: "keycloak", externalIds: ["verified-import"] },
          { config, clock },
        )
      ).created,
    ).toBe(1);
    expect(
      await db
        .selectFrom("external_account")
        .select("synced_email")
        .where("system_id", "=", systemId)
        .where("external_id", "=", "verified-import")
        .executeTakeFirstOrThrow(),
    ).toEqual({ synced_email: "verified@example.com" });
  });
});
