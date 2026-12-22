import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  createKysely,
  createServicePool,
  type DopuskDatabase,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, startPostgres, type TestDatabase } from "@dopusk/testing";
import { FileMigrationProvider, Migrator } from "kysely/migration";
import { findEmailIdentity } from "../../src/auth";
import { setExternalAccountPerson } from "../../src/external-accounts/set-person";
import {
  type Actor,
  applyMemberImport,
  applySystemSnapshot,
  changeManualAccountLink,
  evaluateOidcSignIn,
  linkExternalAccount,
  normalizeEmail,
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
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
`;

describe("verified email and external_account trust at OIDC sign-in", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let config: AppConfig;
  const clock = new ManualClock("2026-08-15T10:00:00.000Z");
  let keycloakSystemId: string;
  let gitlabSystemId: string;
  let adminActor: Actor;
  let settingsRevision = 1;

  async function insertPerson(login: string, email: string | null) {
    return db
      .insertInto("person")
      .values({ login, full_name: login, email, kind: "employee", status: "active" })
      .returning(["id"])
      .executeTakeFirstOrThrow();
  }

  async function saveRegistrationMode(mode: "closed" | "open") {
    const saved = await updateAdminSettings(
      db,
      adminActor,
      { settings: { registration: { mode } }, revision: settingsRevision },
      { clock },
    );
    settingsRevision = saved.revision;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: testDb.appUrl,
        DOPUSK_AUTH_SECRET: "verified-email-session-secret-32bytes",
        DOPUSK_OIDC_CLIENT_SECRET: "verified-email-oidc-secret",
      },
      { profile: "api", yaml: TEST_YAML },
    );
    await syncTargetSystems(db, config.systems);
    keycloakSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;
    gitlabSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;

    const adminPerson = await insertPerson("auth.admin", "auth.admin@example.com");
    await db
      .insertInto("auth_user")
      .values({
        id: "u-auth-admin",
        name: "Auth Admin",
        email: "auth.admin@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: adminPerson.id,
        locale: "en",
      })
      .execute();
    adminActor = {
      kind: "user",
      userId: "u-auth-admin",
      personId: Number(adminPerson.id),
      login: "auth.admin",
      role: "admin",
      locale: "en",
    };
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("trusts people-import provenance for sign-in and clears it on unlink", async () => {
    const person = await insertPerson("people-import-user", null);
    const account = await db
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: "people-import-sub",
        login: "people-import-user",
        person_id: person.id,
        person_imported_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const input = {
      action: "create-user" as const,
      sub: "people-import-sub",
      email: "unverified@example.com",
      emailVerified: false,
      identitySystem: "keycloak",
      clock,
    };
    expect(await evaluateOidcSignIn(db, input)).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: person.id,
    });
    await saveRegistrationMode("open");
    try {
      expect(
        await resolvePersonForNewAuthUser(db, {
          sub: input.sub,
          email: input.email,
          emailVerified: false,
          preferredUsername: "people-import-user",
          identitySystem: "keycloak",
        }),
      ).toBe(person.id);
    } finally {
      await saveRegistrationMode("closed");
    }
    await db
      .transaction()
      .execute((trx) => setExternalAccountPerson(trx, account.id, null, clock.now()));
    const unlinked = await db
      .selectFrom("external_account")
      .select(["person_id", "person_imported_at"])
      .where("id", "=", account.id)
      .executeTakeFirstOrThrow();
    expect(unlinked).toEqual({ person_id: null, person_imported_at: null });
    expect(await evaluateOidcSignIn(db, input)).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
  });

  it("refuses sign-in for an unverified email matching a person before and after snapshot", async () => {
    const victim = await insertPerson("victim.user", "victim@example.com");
    const attackerSub = "kc-unverified-attacker";

    const beforeSnapshot = await evaluateOidcSignIn(db, {
      action: "create-user",
      sub: attackerSub,
      email: "victim@example.com",
      emailVerified: false,
      identitySystem: "keycloak",
      clock,
    });
    expect(beforeSnapshot).toEqual({ allowed: false, reason: "registration_closed" });

    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "account",
          externalId: attackerSub,
          name: "attacker",
          attrs: {
            login: "attacker",
            email: "victim@example.com",
            emailVerified: false,
            enabled: true,
          },
        },
      ],
      membersByGroup: new Map(),
      clock,
    });

    const linkedAccount = await db
      .selectFrom("external_account")
      .select(["person_id"])
      .where("system_id", "=", keycloakSystemId)
      .where("external_id", "=", attackerSub)
      .executeTakeFirstOrThrow();
    expect(linkedAccount.person_id).toBeNull();
    expect(linkedAccount.person_id).not.toBe(victim.id);

    const afterSnapshot = await evaluateOidcSignIn(db, {
      action: "create-user",
      sub: attackerSub,
      email: "victim@example.com",
      emailVerified: false,
      identitySystem: "keycloak",
      clock,
    });
    expect(afterSnapshot).toEqual({ allowed: false, reason: "registration_closed" });
  });

  it("allows Step 2 external_account sign-in only for dopusk-created, imported, or verified-email links", async () => {
    // 1. Created by dopusk (created_by_dopusk = true), even without external_object or verified email
    const dopuskPerson = await insertPerson("dopusk.created", "dopusk.created@example.com");
    await db
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: "kc-dopusk-created",
        login: "dopusk.created",
        person_id: dopuskPerson.id,
        created_by_dopusk: true,
      })
      .execute();

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-dopusk-created",
        email: "other@example.com",
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: dopuskPerson.id,
    });

    // 2. Linked by member import for a person without stored email (email = null, access_grant origin = 'import' in identitySystem)
    const importedPerson = await insertPerson("imported.user", null);
    const kcEntitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: keycloakSystemId,
        code: "kc-imported-group",
        name: "KC Imported Group",
        external_ref: JSON.stringify({ object: "/imported" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: "kc-imported-sub",
        login: "imported.user",
        person_id: importedPerson.id,
        created_by_dopusk: false,
      })
      .execute();
    await db
      .insertInto("access_grant")
      .values({
        person_id: importedPerson.id,
        entitlement_id: kcEntitlement.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .execute();

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-imported-sub",
        email: "imported.user@example.com",
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: importedPerson.id,
    });

    // 3. Linked from a verified email in snapshot (external_object attrs.emailVerified = true)
    const verifiedSnapPerson = await insertPerson("verified.snap", "verified.snap@example.com");
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "account",
          externalId: "kc-verified-snap",
          name: "verified.snap",
          attrs: {
            login: "verified.snap",
            email: "verified.snap@example.com",
            emailVerified: true,
            enabled: true,
          },
        },
      ],
      membersByGroup: new Map(),
      clock,
    });

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-verified-snap",
        email: "verified.snap@example.com",
        emailVerified: true,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: verifiedSnapPerson.id,
    });

    // 4. Untrusted pre-existing external_account (created_by_dopusk = false, no identitySystem import grant,
    //    unverified external_object) must be refused even if an import grant exists in another system (GitLab).
    const untrustedPerson = await insertPerson("untrusted.link", "untrusted.link@example.com");
    const glEntitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: gitlabSystemId,
        code: "gl-imported-project",
        name: "GL Imported Project",
        external_ref: JSON.stringify({ object: "project:demo" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("access_grant")
      .values({
        person_id: untrustedPerson.id,
        entitlement_id: glEntitlement.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .execute();
    await db
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: "kc-untrusted-link",
        login: "untrusted.link",
        person_id: untrustedPerson.id,
        created_by_dopusk: false,
      })
      .execute();
    await db
      .insertInto("external_object")
      .values({
        system_id: keycloakSystemId,
        kind: "account",
        external_id: "kc-untrusted-link",
        parent_external_id: "",
        name: "untrusted.link",
        attrs: JSON.stringify({
          login: "untrusted.link",
          email: "untrusted.link@example.com",
          emailVerified: false,
          enabled: true,
        }),
      })
      .execute();

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-untrusted-link",
        email: "untrusted.link@example.com",
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "registration_closed" });

    // Even in open registration mode, resolvePersonForNewAuthUser must not resolve to the untrusted link.
    await saveRegistrationMode("open");
    try {
      const resolvedId = await resolvePersonForNewAuthUser(db, {
        sub: "kc-untrusted-link",
        email: "untrusted.link@example.com",
        emailVerified: false,
        preferredUsername: "attacker.open",
        identitySystem: "keycloak",
      });
      expect(resolvedId).not.toBe(untrustedPerson.id);
      const created = await db
        .selectFrom("person")
        .select(["email"])
        .where("id", "=", resolvedId)
        .executeTakeFirstOrThrow();
      expect(created.email).toBeNull();
    } finally {
      await saveRegistrationMode("closed");
    }
  });

  it("refuses sign-in via an unverified external_account even after the person receives an import grant (F1)", async () => {
    const victimOne = await insertPerson("f1.victim1", "f1.victim1@example.com");
    const victimTwo = await insertPerson("f1.victim2", "f1.victim2@example.com");
    const staffEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: keycloakSystemId,
        code: "kc-f1-staff",
        name: "KC F1 Staff",
        external_ref: JSON.stringify({ object: "/f1-staff" }),
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: "/f1-staff", name: "F1 Staff", attrs: {} },
        {
          kind: "account",
          externalId: "kc-f1-att-1",
          name: "f1.victim1",
          attrs: {
            login: "f1.victim1",
            email: "f1.victim1@example.com",
            emailVerified: false,
            enabled: true,
          },
        },
        {
          kind: "account",
          externalId: "kc-f1-att-2",
          name: "f1.victim2",
          attrs: {
            login: "f1.victim2",
            email: "f1.victim2@example.com",
            emailVerified: false,
            enabled: true,
          },
        },
      ],
      membersByGroup: new Map([
        [
          "/f1-staff",
          [
            { account: { externalId: "kc-f1-att-1", login: "f1.victim1" }, attrs: {} },
            { account: { externalId: "kc-f1-att-2", login: "f1.victim2" }, attrs: {} },
          ],
        ],
      ]),
      clock,
    });

    // Simulate pre-existing / non-verified links:
    // 1) worker ensureAccount(already) / legacy snapshot link (created_by_dopusk = false)
    await db
      .updateTable("external_account")
      .set({ person_id: victimOne.id, created_by_dopusk: false })
      .where("system_id", "=", keycloakSystemId)
      .where("external_id", "=", "kc-f1-att-1")
      .execute();

    // 2) admin linkExternalAccount from drift service
    const att2Account = await db
      .selectFrom("external_account")
      .select("id")
      .where("system_id", "=", keycloakSystemId)
      .where("external_id", "=", "kc-f1-att-2")
      .executeTakeFirstOrThrow();
    await linkExternalAccount(
      db,
      adminActor,
      Number(att2Account.id),
      { personId: Number(victimTwo.id) },
      { clock },
    );

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-f1-att-1",
        email: "f1.victim1@example.com",
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "registration_closed" });

    // Routine member import grants origin='import' in keycloak to both victims.
    const report = await applyMemberImport(db, adminActor, [Number(staffEnt.id)], {
      config,
      clock,
    });
    expect(report.created).toBe(2);

    // Neither unverified link may sign in as its linked victim after the import grant.
    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-f1-att-1",
        email: "f1.victim1@example.com",
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "registration_closed" });
    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-f1-att-2",
        email: "f1.victim2@example.com",
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "registration_closed" });
  });

  it("keeps the first sign-in of an imported linked account when its address is confirmed and then changes", async () => {
    const importedPerson = await insertPerson("n202.imported", null);
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: keycloakSystemId,
        code: "kc-n202-imported",
        name: "KC N202 Imported",
        external_ref: JSON.stringify({ object: "/n202-imported" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: "kc-n202-sub",
        login: "n202.imported",
        person_id: importedPerson.id,
        created_by_dopusk: false,
      })
      .execute();
    await db
      .insertInto("access_grant")
      .values({
        person_id: importedPerson.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .execute();

    const snapshotWith = (email: string, emailVerified: boolean) =>
      applySystemSnapshot(db, {
        systemId: keycloakSystemId,
        systemCode: "keycloak",
        identitySystemCode: "keycloak",
        objects: [
          {
            kind: "account",
            externalId: "kc-n202-sub",
            name: "n202.imported",
            attrs: { login: "n202.imported", email, emailVerified, enabled: true },
          },
        ],
        membersByGroup: new Map(),
        clock,
      });
    const signIn = (email: string) =>
      evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-n202-sub",
        email,
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      });
    const allowed = {
      allowed: true,
      matchedStep: "external_account",
      personId: importedPerson.id,
    } as const;

    await snapshotWith("n202.first@example.com", false);
    expect(await signIn("n202.first@example.com")).toEqual(allowed);

    await snapshotWith("n202.first@example.com", true);
    const confirmed = await db
      .selectFrom("person")
      .select("email")
      .where("id", "=", importedPerson.id)
      .executeTakeFirstOrThrow();
    expect(confirmed.email).toBe("n202.first@example.com");
    expect(await signIn("n202.first@example.com")).toEqual(allowed);

    await snapshotWith("n202.second@example.com", false);
    expect(await signIn("n202.second@example.com")).toEqual(allowed);

    // An address an admin sets afterwards is not the one the account confirmed: back to refused.
    await db
      .updateTable("person")
      .set({ email: "n202.admin@example.com" })
      .where("id", "=", importedPerson.id)
      .execute();
    expect(await signIn("n202.second@example.com")).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
  });

  it("allows Step 2 sign-in for accounts linked by real applyMemberImport (F3)", async () => {
    const existingVerified = await insertPerson("f3.existing", "f3.existing@example.com");
    const importEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: keycloakSystemId,
        code: "kc-f3-import",
        name: "KC F3 Import",
        external_ref: JSON.stringify({ object: "/f3-import" }),
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: "/f3-import", name: "F3 Import", attrs: {} },
        {
          kind: "account",
          externalId: "kc-f3-unverified-new",
          name: "f3.unverified.new",
          attrs: {
            login: "f3.unverified.new",
            email: "f3.unverified.new@example.com",
            emailVerified: false,
            enabled: true,
          },
        },
        {
          kind: "account",
          externalId: "kc-f3-verified-existing",
          name: "f3.verified.existing",
          attrs: {
            login: "f3.verified.existing",
            email: "f3.existing@example.com",
            emailVerified: true,
            enabled: true,
          },
        },
      ],
      membersByGroup: new Map([
        [
          "/f3-import",
          [
            {
              account: { externalId: "kc-f3-unverified-new", login: "f3.unverified.new" },
              attrs: {},
            },
            {
              account: { externalId: "kc-f3-verified-existing", login: "f3.verified.existing" },
              attrs: {},
            },
          ],
        ],
      ]),
      clock,
    });

    const report = await applyMemberImport(db, adminActor, [Number(importEnt.id)], {
      config,
      clock,
    });
    expect(report.created).toBe(2);

    const newPersonAccount = await db
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", keycloakSystemId)
      .where("external_id", "=", "kc-f3-unverified-new")
      .executeTakeFirstOrThrow();
    expect(newPersonAccount.person_id).not.toBeNull();

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-f3-unverified-new",
        email: "f3.unverified.new@example.com",
        emailVerified: false,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: newPersonAccount.person_id ?? undefined,
    });

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "kc-f3-verified-existing",
        email: "f3.existing@example.com",
        emailVerified: true,
        identitySystem: "keycloak",
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: existingVerified.id,
    });
  });

  it("applies emailTrust policy for account linking, blocked/disabled users, and first sign-in", async () => {
    const activePerson = await insertPerson("link.active", "link.active@example.com");
    const activeUser = await db
      .insertInto("auth_user")
      .values({
        id: "u-link-active",
        name: "Link Active",
        email: "link.active@example.com",
        email_verified: true,
        role: "user",
        banned: false,
        person_id: activePerson.id,
        locale: "en",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("auth_account")
      .values({
        id: "acc-link-active-kc",
        user_id: activeUser.id,
        provider_id: "keycloak",
        account_id: "kc-link-active-sub",
      })
      .execute();

    // Linking via a second provider with trusted verified email succeeds
    expect(
      await evaluateOidcSignIn(db, {
        action: "link-account",
        providerId: "second",
        userId: activeUser.id,
        sub: "second-link-active-sub",
        email: "LINK.ACTIVE@EXAMPLE.COM",
        emailVerified: true,
        emailTrust: "claim",
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "account_link",
      personId: activePerson.id,
    });

    // Re-linking the same provider with a different sub is refused
    expect(
      await evaluateOidcSignIn(db, {
        action: "link-account",
        providerId: "keycloak",
        userId: activeUser.id,
        sub: "kc-different-sub",
        email: "link.active@example.com",
        emailVerified: true,
        emailTrust: "claim",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "account_not_linked" });

    // Unverified email under claim and any email under never are refused with account_not_linked
    expect(
      await evaluateOidcSignIn(db, {
        action: "link-account",
        providerId: "second",
        userId: activeUser.id,
        sub: "second-unverified-sub",
        email: "link.active@example.com",
        emailVerified: false,
        emailTrust: "claim",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "account_not_linked" });

    expect(
      await evaluateOidcSignIn(db, {
        action: "link-account",
        providerId: "second",
        userId: activeUser.id,
        sub: "second-never-sub",
        email: "link.active@example.com",
        emailVerified: true,
        emailTrust: "never",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "account_not_linked" });

    // emailTrust: always accepts an email without the verified flag for linking
    expect(
      await evaluateOidcSignIn(db, {
        action: "link-account",
        providerId: "second",
        userId: activeUser.id,
        sub: "second-always-sub",
        email: "link.active@example.com",
        emailVerified: false,
        emailTrust: "always",
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "account_link",
      personId: activePerson.id,
    });

    // Blocked user and disabled person are refused when linking
    const bannedPerson = await insertPerson("link.banned", "link.banned@example.com");
    const bannedUser = await db
      .insertInto("auth_user")
      .values({
        id: "u-link-banned",
        name: "Link Banned",
        email: "link.banned@example.com",
        email_verified: true,
        role: "user",
        banned: true,
        ban_reason: "policy",
        person_id: bannedPerson.id,
        locale: "en",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    expect(
      await evaluateOidcSignIn(db, {
        action: "link-account",
        providerId: "second",
        userId: bannedUser.id,
        sub: "second-banned-sub",
        email: "link.banned@example.com",
        emailVerified: true,
        emailTrust: "claim",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "sign_in_blocked" });

    const disabledPerson = await db
      .insertInto("person")
      .values({
        login: "link.disabled",
        full_name: "Link Disabled",
        email: "link.disabled@example.com",
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const disabledUser = await db
      .insertInto("auth_user")
      .values({
        id: "u-link-disabled",
        name: "Link Disabled",
        email: "link.disabled@example.com",
        email_verified: true,
        role: "user",
        banned: false,
        person_id: disabledPerson.id,
        locale: "en",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    expect(
      await evaluateOidcSignIn(db, {
        action: "link-account",
        providerId: "second",
        userId: disabledUser.id,
        sub: "second-disabled-sub",
        email: "link.disabled@example.com",
        emailVerified: true,
        emailTrust: "claim",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "person_disabled" });

    // Existing auth_user with unverified local email cannot be linked implicitly
    const unverifiedLocalPerson = await insertPerson("link.unvlocal", "link.unvlocal@example.com");
    const unverifiedLocalUser = await db
      .insertInto("auth_user")
      .values({
        id: "u-link-unvlocal",
        name: "Link Unverified Local",
        email: "link.unvlocal@example.com",
        email_verified: false,
        role: "user",
        banned: false,
        person_id: unverifiedLocalPerson.id,
        locale: "en",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    expect(
      await evaluateOidcSignIn(db, {
        action: "link-account",
        providerId: "second",
        userId: unverifiedLocalUser.id,
        sub: "second-unvlocal-sub",
        email: "link.unvlocal@example.com",
        emailVerified: true,
        emailTrust: "claim",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "account_not_linked" });

    // First sign-in: always trusts unverified email; never ignores email_verified=true and stores null email in open mode
    const invitedAlways = await insertPerson("invited.always", "invited.always@example.com");
    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "always-first-sub",
        email: "invited.always@example.com",
        emailVerified: false,
        emailTrust: "always",
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "person_email",
      personId: invitedAlways.id,
    });

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "never-first-sub",
        email: "invited.always@example.com",
        emailVerified: true,
        emailTrust: "never",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "registration_closed" });

    await saveRegistrationMode("open");
    try {
      const neverCreatedPersonId = await resolvePersonForNewAuthUser(db, {
        sub: "never-open-sub",
        email: "never.open@example.com",
        emailVerified: true,
        emailTrust: "never",
        preferredUsername: "never.open",
      });
      const neverCreated = await db
        .selectFrom("person")
        .select("email")
        .where("id", "=", neverCreatedPersonId)
        .executeTakeFirstOrThrow();
      expect(neverCreated.email).toBeNull();

      // Existing auth_user cannot be bypassed on create-user with untrusted email (spaces/case),
      // even when person.email is null (created under emailTrust: never) or set.
      const dupWithPersonEmail = await insertPerson("dup.open", "dup.open@example.com");
      await db
        .insertInto("auth_user")
        .values({
          id: "u-dup-open",
          name: "Dup Open",
          email: "dup.open@example.com",
          email_verified: true,
          role: "user",
          banned: false,
          person_id: dupWithPersonEmail.id,
          locale: "en",
        })
        .execute();

      const dupWithNullPersonEmail = await insertPerson("dup.null", null);
      await db
        .insertInto("auth_user")
        .values({
          id: "u-dup-null",
          name: "Dup Null",
          email: "dup.null@example.com",
          email_verified: false,
          role: "user",
          banned: false,
          person_id: dupWithNullPersonEmail.id,
          locale: "en",
        })
        .execute();

      for (const candidateEmail of [" Dup.Open@EXAMPLE.COM ", " Dup.Null@EXAMPLE.COM "]) {
        expect(
          await evaluateOidcSignIn(db, {
            action: "create-user",
            sub: `never-dup-${candidateEmail}`,
            email: candidateEmail,
            emailVerified: true,
            emailTrust: "never",
            clock,
          }),
        ).toEqual({ allowed: false, reason: "account_not_linked" });

        expect(
          await evaluateOidcSignIn(db, {
            action: "create-user",
            sub: `claim-unverified-dup-${candidateEmail}`,
            email: candidateEmail,
            emailVerified: false,
            emailTrust: "claim",
            clock,
          }),
        ).toEqual({ allowed: false, reason: "account_not_linked" });
      }
    } finally {
      await saveRegistrationMode("closed");
    }
  });

  it("signs in through a snapshot link but never a manual one on a secondary provider", async () => {
    const victim = await insertPerson("manual.victim", "manual.victim@example.com");
    const colleague = await insertPerson("gl.colleague", "gl.colleague@example.com");
    await applySystemSnapshot(db, {
      systemId: gitlabSystemId,
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "account",
          externalId: "gl-shared-mailbox",
          name: "shared.mailbox",
          attrs: {
            login: "shared.mailbox",
            email: "shared.mailbox@example.net",
            emailVerified: true,
            enabled: true,
          },
        },
        {
          kind: "account",
          externalId: "gl-colleague",
          name: "gl.colleague",
          attrs: {
            login: "gl.colleague",
            email: "gl.colleague@example.com",
            emailVerified: true,
            enabled: true,
          },
        },
      ],
      membersByGroup: new Map(),
      clock,
    });
    const account = await db
      .selectFrom("external_account")
      .select("id")
      .where("system_id", "=", gitlabSystemId)
      .where("external_id", "=", "gl-shared-mailbox")
      .executeTakeFirstOrThrow();
    await changeManualAccountLink(db, adminActor, Number(account.id), Number(victim.id), "link", {
      identitySystem: "keycloak",
      clock,
    });

    const attacker = {
      sub: "gl-shared-mailbox",
      email: "shared.mailbox@example.net",
      emailVerified: true,
      identitySystem: "gitlab",
    };
    expect(await evaluateOidcSignIn(db, { ...attacker, action: "create-user", clock })).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
    expect(
      await resolvePersonForNewAuthUser(db, {
        ...attacker,
        preferredUsername: "shared.mailbox",
      }),
    ).not.toBe(victim.id);

    expect(
      await evaluateOidcSignIn(db, {
        action: "create-user",
        sub: "gl-colleague",
        email: "gl.other@example.net",
        emailVerified: true,
        identitySystem: "gitlab",
        clock,
      }),
    ).toEqual({ allowed: true, matchedStep: "external_account", personId: colleague.id });
  });

  it("finds canonical stored identities from equivalent input", async () => {
    const cases = [
      ["space", " Legacy.Space@Example.COM ", "legacy.space@example.com"],
      ["tab", "\tLegacy.Tab@Example.COM\t", "legacy.tab@example.com"],
      ["nbsp", "\u00A0Legacy.Nbsp@Example.COM\u00A0", "legacy.nbsp@example.com"],
      ["em", "\u2003Legacy.Em@Example.COM\u2003", "legacy.em@example.com"],
      ["case", "Legacy.Case@Example.COM", "legacy.case@example.com"],
      ["dotted-i", "İ@Example.COM", "i\u0307@example.com"],
      ["sigma", "ΟΣ@Example.COM", "ος@example.com"],
      ["nfd", "Legacy.Jose\u0301@Example.COM", "legacy.jos\u00E9@example.com"],
      ["nfc", "Legacy.Nfc.Jos\u00E9@Example.COM", "legacy.nfc.jos\u00E9@example.com"],
    ] as const;
    for (const [name, input, expected] of cases) {
      expect(normalizeEmail(input), name).toBe(expected);
      const person = await insertPerson(`norm.${name}`, null);
      const userId = `u-norm-${name}`;
      await db
        .insertInto("auth_user")
        .values({
          id: userId,
          name,
          email: expected,
          email_verified: true,
          role: "user",
          banned: false,
          person_id: person.id,
          locale: "en",
        })
        .execute();
      const stored = await db
        .selectFrom("auth_user")
        .select("email")
        .where("id", "=", userId)
        .executeTakeFirstOrThrow();
      expect(stored.email, name).toBe(expected);
      expect((await findEmailIdentity(db, input)).user?.id, name).toBe(userId);

      const personOnlyEmail = `person.${expected}`;
      const personOnlyInput = ` \tperson.${input.trimStart()}`;
      const personOnly = await insertPerson(`norm.person.${name}`, personOnlyEmail);
      expect((await findEmailIdentity(db, personOnlyInput)).person?.id, `${name} person`).toBe(
        personOnly.id,
      );
      expect(
        await evaluateOidcSignIn(db, {
          action: "create-user",
          sub: `norm-person-sub-${name}`,
          email: personOnlyInput,
          emailVerified: true,
          emailTrust: "claim",
          clock,
        }),
        `${name} sign-in`,
      ).toEqual({
        allowed: true,
        matchedStep: "person_email",
        personId: personOnly.id,
      });
    }
  });

  it("keeps pre-025 NFD and whitespace-padded synced_email trusted for Step 2 OIDC sign-in after migration 025", async () => {
    const postgres = await startPostgres();
    const upgradeDb = createKysely(createServicePool({ connectionString: postgres.url }));
    try {
      const migrator = new Migrator({
        db: upgradeDb,
        provider: new FileMigrationProvider({
          fs,
          path,
          migrationFolder: path.join(
            path.dirname(Bun.resolveSync("@dopusk/db", import.meta.dir)),
            "migrations",
          ),
        }),
      });
      expect((await migrator.migrateTo("024_drift_account_state")).error).toBeUndefined();

      // syncTargetSystems writes columns that later migrations add, so it cannot seed schema 024.
      const kcSystem = await upgradeDb
        .insertInto("target_system")
        .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow();
      const kcEnt = await upgradeDb
        .insertInto("entitlement")
        .values({
          system_id: kcSystem.id,
          code: "kc-pre025-import",
          name: "KC Pre-025 Import",
          external_ref: JSON.stringify({ object: "/pre025" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const jose = await upgradeDb
        .insertInto("person")
        .values({
          login: "pre025.jose",
          full_name: "Jose Pre025",
          email: "jose\u0301@example.com",
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const alice = await upgradeDb
        .insertInto("person")
        .values({
          login: "pre025.alice",
          full_name: "Alice Pre025",
          email: " Alice@Example.COM ",
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      await upgradeDb
        .insertInto("external_account")
        .values([
          {
            system_id: kcSystem.id,
            external_id: "kc-pre025-jose",
            login: "pre025.jose",
            person_id: jose.id,
            created_by_dopusk: false,
            synced_email: "jose\u0301@example.com",
          },
          {
            system_id: kcSystem.id,
            external_id: "kc-pre025-alice",
            login: "pre025.alice",
            person_id: alice.id,
            created_by_dopusk: false,
            synced_email: " alice@example.com ",
          },
        ])
        .execute();
      await upgradeDb
        .insertInto("access_grant")
        .values([
          {
            person_id: jose.id,
            entitlement_id: kcEnt.id,
            origin: "import",
            status: "active",
            valid_from: clock.now(),
          },
          {
            person_id: alice.id,
            entitlement_id: kcEnt.id,
            origin: "import",
            status: "active",
            valid_from: clock.now(),
          },
        ])
        .execute();

      expect((await migrator.migrateToLatest()).error).toBeUndefined();

      expect(
        await evaluateOidcSignIn(upgradeDb, {
          action: "create-user",
          sub: "kc-pre025-jose",
          email: "Jose\u0301@Example.COM",
          emailVerified: false,
          identitySystem: "keycloak",
          clock,
        }),
      ).toEqual({
        allowed: true,
        matchedStep: "external_account",
        personId: jose.id,
      });

      expect(
        await evaluateOidcSignIn(upgradeDb, {
          action: "create-user",
          sub: "kc-pre025-alice",
          email: "alice@example.com",
          emailVerified: false,
          identitySystem: "keycloak",
          clock,
        }),
      ).toEqual({
        allowed: true,
        matchedStep: "external_account",
        personId: alice.id,
      });
    } finally {
      await upgradeDb.destroy();
      await postgres.stop();
    }
  }, 120_000);
});
