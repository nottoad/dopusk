import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  evaluateOidcSignIn,
  resolvePersonForNewAuthUser,
  updateAdminSettings,
} from "../../src/index";

const TEST_YAML = `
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
  - code: github
    name: GitHub
    type: github
    connection:
      org: example
`;

// A provider with `emailTrust: never` (GitHub): the numeric subject is the only way to a person.
describe("sign-in matching by external account subject without email trust", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  const clock = new ManualClock("2026-11-01T10:00:00.000Z");
  let githubSystemId: string;
  let keycloakSystemId: string;
  let settingsRevision = 1;
  const adminActor: Actor = {
    kind: "user",
    userId: "u-github-admin",
    personId: 1,
    login: "github.admin",
    role: "admin",
    locale: "en",
  };

  async function insertPerson(login: string, email: string | null) {
    return db
      .insertInto("person")
      .values({ login, full_name: login, email, kind: "employee", status: "active" })
      .returning(["id"])
      .executeTakeFirstOrThrow();
  }

  async function saveRegistrationMode(
    mode: "closed" | "open" | "domain",
    allowedDomains: string[] = [],
  ) {
    const saved = await updateAdminSettings(
      db,
      adminActor,
      { settings: { registration: { mode, allowedDomains } }, revision: settingsRevision },
      { clock },
    );
    settingsRevision = saved.revision;
  }

  const decide = (overrides: Partial<Parameters<typeof evaluateOidcSignIn>[1]> = {}) =>
    evaluateOidcSignIn(db, {
      action: "create-user",
      providerId: "github",
      sub: "4242",
      email: "dev@example.com",
      emailVerified: true,
      emailTrust: "never",
      identitySystem: "github",
      clock,
      ...overrides,
    });

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    const config: AppConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: testDb.appUrl,
        DOPUSK_AUTH_SECRET: "github-id-match-session-secret-32bytes",
        DOPUSK_OIDC_CLIENT_SECRET: "github-id-match-oidc-secret",
      },
      { profile: "api", yaml: TEST_YAML },
    );
    await syncTargetSystems(db, config.systems);
    githubSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "github")
        .executeTakeFirstOrThrow()
    ).id;
    keycloakSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("lands on the holder of a trusted GitHub account with that user ID", async () => {
    const dev = await insertPerson("github.dev", "dev@example.com");
    await db
      .insertInto("external_account")
      .values({
        system_id: githubSystemId,
        external_id: "4242",
        login: "someone-else",
        person_id: dev.id,
        created_by_dopusk: true,
      })
      .execute();

    expect(await decide()).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: dev.id,
    });
    expect(await decide({ sub: " 4242 " })).toMatchObject({ personId: dev.id });
    expect(await decide({ sub: "4243" })).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
  });

  it("trusts an imported GitHub account only through its holder's address and an imported grant", async () => {
    const imported = await insertPerson("github.imported", "imported@example.com");
    const { id: accountId } = await db
      .insertInto("external_account")
      .values({
        system_id: githubSystemId,
        external_id: "5150",
        login: "github.imported",
        person_id: imported.id,
        created_by_dopusk: false,
        synced_email: "imported@example.com",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const subject = { sub: "5150", email: "imported@example.com" };

    expect(await decide(subject)).toEqual({
      allowed: false,
      reason: "registration_closed",
    });

    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: githubSystemId,
        code: "team:platform",
        name: "Platform",
        external_ref: JSON.stringify({ object: "team:example/platform", level: "member" }),
        approval_class: "standard",
        approvals_required: null,
        is_requestable: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("access_grant")
      .values({
        person_id: imported.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .execute();

    expect(await decide(subject)).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: imported.id,
    });

    // The address moved on: the link is no longer covered by it.
    await db
      .updateTable("person")
      .set({ email: "moved@example.com" })
      .where("id", "=", imported.id)
      .execute();
    expect(await decide(subject)).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
    await db.deleteFrom("external_account").where("id", "=", accountId).execute();
  });

  it("never reaches a person by email and never links to a user by email", async () => {
    await insertPerson("github.emailmatch", "match@example.com");
    const unlinked = { sub: "unlinked-subject", email: "match@example.com" };

    expect(await decide(unlinked)).toEqual({ allowed: false, reason: "registration_closed" });
    expect(await decide({ ...unlinked, email: "MATCH@example.com", emailVerified: true })).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
    await saveRegistrationMode("open");
    expect(await decide(unlinked)).toEqual({ allowed: true, matchedStep: "registration_open" });
    await saveRegistrationMode("domain", ["example.com"]);
    expect(await decide(unlinked)).toEqual({
      allowed: false,
      reason: "domain_not_allowed",
    });
    await saveRegistrationMode("closed", ["example.com"]);

    const person = await insertPerson("github.linktarget", "linktarget@example.com");
    const user = await db
      .insertInto("auth_user")
      .values({
        id: "u-github-linktarget",
        name: "Link Target",
        email: "linktarget@example.com",
        email_verified: true,
        role: "user",
        person_id: person.id,
        locale: "en",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(
      await decide({
        action: "link-account",
        userId: user.id,
        sub: "6161",
        email: "linktarget@example.com",
      }),
    ).toEqual({ allowed: false, reason: "account_not_linked" });

    // An account of another system that shares the subject is not this provider's account.
    const other = await insertPerson("github.othersystem", null);
    await db
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: "7171",
        login: "github.othersystem",
        person_id: other.id,
        created_by_dopusk: true,
      })
      .execute();
    expect(await decide({ sub: "7171" })).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
  });

  it("creates a person without an email from the login and keeps a matched person", async () => {
    await insertPerson("github.emailonly", "newcomer@example.com");
    const matched = await insertPerson("github.matched", null);

    expect(
      await resolvePersonForNewAuthUser(db, {
        sub: "8282",
        email: "newcomer@example.com",
        emailVerified: true,
        emailTrust: "never",
        name: "New Comer",
        preferredUsername: "octo.new",
        identitySystem: "github",
      }),
    ).not.toBeUndefined();
    const created = await db
      .selectFrom("person")
      .select(["id", "login", "full_name", "email"])
      .where("person.login", "=", "octo.new")
      .executeTakeFirstOrThrow();
    expect(created).toMatchObject({ full_name: "New Comer", email: null });

    expect(
      await resolvePersonForNewAuthUser(db, {
        sub: "9393",
        email: "newcomer@example.com",
        emailVerified: true,
        emailTrust: "never",
        identitySystem: "github",
        matchedPersonId: matched.id,
      }),
    ).toBe(matched.id);
  });
});
