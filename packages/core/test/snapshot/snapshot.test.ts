import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { ExternalMember, ExternalObject } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { adminSystemsListResponseSchema, type SystemLastCheck } from "@dopusk/contract";
import { grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  AppError,
  applySystemSnapshot,
  getSystemIcon,
  getSystemSnapshotMeta,
  listAdminSystems,
  listSnapshotObjects,
  saveSystemFavicon,
} from "../../src/index";

const ADMIN_ACTOR: Actor = {
  kind: "user",
  userId: "u-admin",
  personId: 1,
  login: "admin",
  role: "admin",
  locale: "en",
};

const REGULAR_ACTOR: Actor = {
  kind: "user",
  userId: "u-user",
  personId: 2,
  login: "alice",
  role: "user",
  locale: "en",
};

describe("core snapshot storage, reconciliation, and queries", () => {
  let tdb: TestDatabase;
  let idpSystemId: string;
  let gitlabSystemId: string;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    const idp = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "keycloak-idp", name: "Keycloak IdP", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    idpSystemId = idp.id;

    const gl = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "gitlab-main", name: "GitLab Main", connector_type: "gitlab", mark: 3 })
      .returning("id")
      .executeTakeFirstOrThrow();
    gitlabSystemId = gl.id;
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("returns snapshotMissing before any snapshot, stores fake connector snapshot, deduplicates repeats, and removes disappeared objects", async () => {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_AUTH_SECRET: "test-session-secret-value",
        DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-client-secret",
        DOPUSK_DATABASE_URL: tdb.appUrl,
      },
      {
        profile: "api",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk",
          "      forbiddenRoles:",
          "        realm: [custom-forbidden]",
          "  - code: gitlab-main",
          "    name: GitLab Main",
          "    type: gitlab",
          "    connection:",
          "      baseUrl: https://gitlab.example.com",
          "",
        ].join("\n"),
      },
    );

    const beforeMeta = await getSystemSnapshotMeta(tdb.appDb, idpSystemId);
    expect(beforeMeta).toEqual({ snapshotAt: null, snapshotMissing: true });

    const beforeQuery = await listSnapshotObjects(
      tdb.appDb,
      ADMIN_ACTOR,
      "keycloak-idp",
      {},
      config,
    );
    expect(beforeQuery).toEqual({
      items: [],
      nextCursor: null,
      snapshotAt: null,
      snapshotMissing: true,
    });

    const fake = new FakeConnector({
      accounts: [
        { externalId: "u-1", login: "alice" },
        { externalId: "u-2", login: "bob" },
      ],
      groups: { "/alpha": "Alpha", "/beta": "Beta" },
      roles: ["reader", "admin", "custom-forbidden"],
      members: { "/alpha": ["u-1", "u-2"] },
    });

    const clock = new ManualClock("2026-08-01T10:00:00.000Z");
    const objects1 = await fake.listObjects();
    const members1 = new Map<string, readonly ExternalMember[]>();
    for (const obj of objects1) {
      if (obj.kind === "group") {
        members1.set(obj.externalId, await fake.listMembers(obj.externalId));
      }
    }

    const res1 = await applySystemSnapshot(tdb.appDb, {
      systemId: idpSystemId,
      systemCode: "keycloak-idp",
      identitySystemCode: "keycloak-idp",
      objects: objects1,
      membersByGroup: members1,
      clock,
    });
    expect(res1.counts.groups).toBe(2);
    expect(res1.counts.roles).toBe(3);
    expect(res1.counts.accounts).toBe(2);
    expect(res1.counts.memberships).toBe(2);

    // Repeat with same connector state -> no duplicates, updated seen_at
    clock.advanceBy(60_000);
    await applySystemSnapshot(tdb.appDb, {
      systemId: idpSystemId,
      systemCode: "keycloak-idp",
      identitySystemCode: "keycloak-idp",
      objects: objects1,
      membersByGroup: members1,
      clock,
    });

    const rowsAfterRepeat = await tdb.appDb
      .selectFrom("external_object")
      .select(["kind", "external_id", "parent_external_id", "seen_at"])
      .where("system_id", "=", idpSystemId)
      .execute();
    expect(rowsAfterRepeat).toHaveLength(9);
    for (const row of rowsAfterRepeat) {
      expect(row.seen_at.toISOString()).toBe("2026-08-01T10:01:00.000Z");
    }

    // Remove /beta and u-2 -> disappeared objects leave the snapshot
    fake.groups.delete("/beta");
    fake.accounts.delete("u-2");
    fake.memberships.get("/alpha")?.delete("u-2");

    clock.advanceBy(60_000);
    const objects2 = await fake.listObjects();
    const members2 = new Map<string, readonly ExternalMember[]>();
    for (const obj of objects2) {
      if (obj.kind === "group") {
        members2.set(obj.externalId, await fake.listMembers(obj.externalId));
      }
    }
    await applySystemSnapshot(tdb.appDb, {
      systemId: idpSystemId,
      systemCode: "keycloak-idp",
      identitySystemCode: "keycloak-idp",
      objects: objects2,
      membersByGroup: members2,
      clock,
    });

    const groupsAfterDelete = await listSnapshotObjects(
      tdb.appDb,
      ADMIN_ACTOR,
      "keycloak-idp",
      { kind: "group" },
      config,
    );
    expect(groupsAfterDelete.snapshotMissing).toBe(false);
    expect(groupsAfterDelete.snapshotAt).toBe("2026-08-01T10:02:00.000Z");
    expect(groupsAfterDelete.items.map((item) => item.externalId)).toEqual(["/alpha"]);

    // Verify role pagination and access control
    const page1 = await listSnapshotObjects(
      tdb.appDb,
      ADMIN_ACTOR,
      "keycloak-idp",
      { kind: "role", limit: 2 },
      config,
    );
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listSnapshotObjects(
      tdb.appDb,
      ADMIN_ACTOR,
      "keycloak-idp",
      { kind: "role", limit: 2, cursor: page1.nextCursor ?? undefined },
      config,
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();

    await expect(
      listSnapshotObjects(tdb.appDb, REGULAR_ACTOR, "keycloak-idp", {}, config),
    ).rejects.toThrow(AppError);
  });

  it("marks forbidden roles in role query (defaults and config forbiddenRoles) and supports q search", async () => {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_AUTH_SECRET: "test-session-secret-value",
        DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-client-secret",
        DOPUSK_DATABASE_URL: tdb.appUrl,
      },
      {
        profile: "api",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk",
          "      forbiddenRoles:",
          "        realm: [custom-forbidden]",
          "        clients:",
          "          app-client: [super-admin]",
          "",
        ].join("\n"),
      },
    );
    const clock = new ManualClock("2026-08-01T11:00:00.000Z");
    const roleObjects: ExternalObject[] = [
      {
        kind: "role",
        externalId: "realm:reader",
        name: "reader",
        attrs: { scope: "realm", role: "reader", forbidden: false },
      },
      {
        kind: "role",
        externalId: "realm:admin",
        name: "admin",
        attrs: { scope: "realm", role: "admin", forbidden: true },
      },
      {
        kind: "role",
        externalId: "realm:custom-forbidden",
        name: "custom-forbidden",
        attrs: { scope: "realm", role: "custom-forbidden" },
      },
      {
        kind: "role",
        externalId: "client:realm-management:manage-users",
        name: "realm-management:manage-users",
        attrs: { scope: "client", client: "realm-management", role: "manage-users" },
      },
      {
        kind: "role",
        externalId: "client:app-client:super-admin",
        name: "app-client:super-admin",
        attrs: { scope: "client", client: "app-client", role: "super-admin" },
      },
    ];

    await applySystemSnapshot(tdb.appDb, {
      systemId: idpSystemId,
      systemCode: "keycloak-idp",
      identitySystemCode: "keycloak-idp",
      objects: roleObjects,
      membersByGroup: new Map(),
      clock,
    });

    const rolesRes = await listSnapshotObjects(
      tdb.appDb,
      ADMIN_ACTOR,
      "keycloak-idp",
      {
        kind: "role",
      },
      config,
    );
    expect(
      rolesRes.items.map((item) => ({ id: item.externalId, forbidden: item.forbidden })),
    ).toEqual([
      { id: "realm:reader", forbidden: false },
      { id: "realm:admin", forbidden: true },
      { id: "realm:custom-forbidden", forbidden: true },
      { id: "client:realm-management:manage-users", forbidden: true },
      { id: "client:app-client:super-admin", forbidden: true },
    ]);

    const searchRes = await listSnapshotObjects(
      tdb.appDb,
      ADMIN_ACTOR,
      "keycloak-idp",
      {
        kind: "role",
        q: "manage-users",
      },
      config,
    );
    expect(searchRes.items.map((item) => item.externalId)).toEqual([
      "client:realm-management:manage-users",
    ]);
  });

  it("reconciles external_account by sub or unique email, leaves ambiguous or login-only unlinked, and fills empty person title/team", async () => {
    const subPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "sub-person",
        full_name: "Sub Person",
        email: "sub.person@example.com",
        title: "Existing Title",
        team: null,
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "auth-sub-user",
        name: "Sub Person",
        email: "sub.person@example.com",
        person_id: subPerson.id,
        locale: "en",
      })
      .execute();

    await tdb.ownerDb
      .insertInto("auth_account")
      .values({
        id: "auth-acc-sub",
        user_id: "auth-sub-user",
        provider_id: "keycloak",
        account_id: "kc-sub-100",
      })
      .execute();

    const uniqueEmailPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "email-person",
        full_name: "Email Person",
        email: "unique.email@example.com",
        title: null,
        team: null,
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const unverifiedEmailPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "unverified-snap-person",
        full_name: "Unverified Snap Person",
        email: "unverified.snap@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "omitted-snap-person",
        full_name: "Omitted Snap Person",
        email: "omitted.snap@example.com",
        status: "active",
      })
      .execute();

    // Two people sharing the same email (employee + legacy) -> ambiguous
    await tdb.ownerDb
      .insertInto("person")
      .values([
        {
          login: "ambig-emp",
          full_name: "Ambiguous Employee",
          email: "shared@example.com",
          kind: "employee",
          status: "active",
        },
        {
          login: "ambig-legacy",
          full_name: "Ambiguous Legacy",
          email: "shared@example.com",
          kind: "legacy",
          status: "active",
        },
      ])
      .execute();

    // Two unlinked accounts in the same snapshot sharing one email -> leave both unlinked
    await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "dup-snap-person",
        full_name: "Dup Snapshot Person",
        email: "dup.snapshot@example.com",
        status: "active",
      })
      .execute();

    // Person matching ONLY by login (different email)
    await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "login-only-user",
        full_name: "Login Only",
        email: "real.login.only@example.com",
        status: "active",
      })
      .execute();

    const clock = new ManualClock("2026-08-01T12:00:00.000Z");
    const idpAccounts: ExternalObject[] = [
      {
        kind: "account",
        externalId: "kc-sub-100",
        name: "different-login",
        attrs: {
          login: "different-login",
          email: "other@example.com",
          title: "Should Not Overwrite",
          team: "Platform",
        },
      },
      {
        kind: "account",
        externalId: "kc-email-200",
        name: "not-matching-login",
        attrs: {
          login: "not-matching-login",
          email: "UNIQUE.EMAIL@EXAMPLE.COM",
          emailVerified: true,
          title: "Backend Engineer",
          team: "Core",
        },
      },
      {
        kind: "account",
        externalId: "kc-unverified-201",
        name: "unverified-snap",
        attrs: {
          login: "unverified-snap",
          email: "unverified.snap@example.com",
          emailVerified: false,
        },
      },
      {
        kind: "account",
        externalId: "kc-omitted-202",
        name: "omitted-snap",
        attrs: {
          login: "omitted-snap",
          email: "omitted.snap@example.com",
        },
      },
      {
        kind: "account",
        externalId: "kc-ambig-300",
        name: "ambig",
        attrs: {
          login: "ambig",
          email: "shared@example.com",
        },
      },
      {
        kind: "account",
        externalId: "kc-login-400",
        name: "login-only-user",
        attrs: {
          login: "login-only-user",
          email: "mismatch@example.com",
        },
      },
      {
        kind: "account",
        externalId: "kc-dup-email-501",
        name: "dup-email-1",
        attrs: {
          login: "dup-email-1",
          email: "dup.snapshot@example.com",
        },
      },
      {
        kind: "account",
        externalId: "kc-dup-email-502",
        name: "dup-email-2",
        attrs: {
          login: "dup-email-2",
          email: "DUP.SNAPSHOT@EXAMPLE.COM",
        },
      },
    ];

    await applySystemSnapshot(tdb.appDb, {
      systemId: idpSystemId,
      systemCode: "keycloak-idp",
      identitySystemCode: "keycloak-idp",
      objects: idpAccounts,
      membersByGroup: new Map(),
      clock,
    });

    const idpExtAccounts = await tdb.appDb
      .selectFrom("external_account")
      .select(["external_id", "person_id", "login"])
      .where("system_id", "=", idpSystemId)
      .execute();
    const byExtId = new Map(idpExtAccounts.map((row) => [row.external_id, row]));

    expect(byExtId.get("kc-sub-100")?.person_id).toBe(subPerson.id);
    expect(byExtId.get("kc-email-200")?.person_id).toBe(uniqueEmailPerson.id);
    expect(byExtId.get("kc-unverified-201")?.person_id).toBeNull();
    expect(byExtId.get("kc-omitted-202")?.person_id).toBeNull();
    expect(byExtId.get("kc-ambig-300")?.person_id).toBeNull();
    expect(byExtId.get("kc-login-400")?.person_id).toBeNull();
    expect(byExtId.get("kc-dup-email-501")?.person_id).toBeNull();
    expect(byExtId.get("kc-dup-email-502")?.person_id).toBeNull();

    // Check title/team enrichment on identity system
    const refreshedSubPerson = await tdb.appDb
      .selectFrom("person")
      .select(["title", "team"])
      .where("id", "=", subPerson.id)
      .executeTakeFirstOrThrow();
    expect(refreshedSubPerson.title).toBe("Existing Title");
    expect(refreshedSubPerson.team).toBe("Platform");

    const refreshedEmailPerson = await tdb.appDb
      .selectFrom("person")
      .select(["title", "team"])
      .where("id", "=", uniqueEmailPerson.id)
      .executeTakeFirstOrThrow();
    expect(refreshedEmailPerson.title).toBe("Backend Engineer");
    expect(refreshedEmailPerson.team).toBe("Core");

    // Now test secondary system (GitLab) matching by identity system sub (externUid) and storing membership attrs
    const glObjects: ExternalObject[] = [
      {
        kind: "group",
        externalId: "group:platform/core",
        name: "Core",
        attrs: { gitlabKind: "group", fullPath: "platform/core" },
      },
      {
        kind: "account",
        externalId: "9001",
        name: "gl-sub-alias",
        attrs: {
          login: "gl-sub-alias",
          email: "wrong@example.com",
          externUid: "kc-sub-100",
        },
      },
      {
        kind: "account",
        externalId: "9002",
        name: "login-only-user",
        attrs: {
          login: "login-only-user",
        },
      },
      {
        kind: "account",
        externalId: "9003",
        name: "gl-email-only",
        attrs: {
          login: "gl-email-only",
          email: "unverified.snap@example.com",
        },
      },
    ];
    const glMembers = new Map<string, readonly ExternalMember[]>([
      [
        "group:platform/core",
        [
          {
            account: { externalId: "9001", login: "gl-sub-alias" },
            attrs: { level: "maintainer", accessLevelCode: 40 },
          },
        ],
      ],
    ]);

    await applySystemSnapshot(tdb.appDb, {
      systemId: gitlabSystemId,
      systemCode: "gitlab-main",
      identitySystemCode: "keycloak-idp",
      objects: glObjects,
      membersByGroup: glMembers,
      clock,
    });

    const glExtAccounts = await tdb.appDb
      .selectFrom("external_account")
      .select(["external_id", "person_id"])
      .where("system_id", "=", gitlabSystemId)
      .execute();
    const glByExtId = new Map(glExtAccounts.map((row) => [row.external_id, row]));
    expect(glByExtId.get("9001")?.person_id).toBe(subPerson.id);
    expect(glByExtId.get("9002")?.person_id).toBeNull();
    expect(glByExtId.get("9003")?.person_id).toBe(unverifiedEmailPerson.id);

    const membershipRow = await tdb.appDb
      .selectFrom("external_object")
      .select(["attrs", "parent_external_id", "external_id"])
      .where("system_id", "=", gitlabSystemId)
      .where("kind", "=", "membership")
      .executeTakeFirstOrThrow();
    expect(membershipRow.parent_external_id).toBe("group:platform/core");
    expect(membershipRow.external_id).toBe("9001");
    expect(membershipRow.attrs).toEqual({ level: "maintainer", accessLevelCode: 40 });
  });

  it("matches extern_uid against the login of an identity system account when asked to, and to nothing else", async () => {
    const person = async (login: string): Promise<string> =>
      (
        await tdb.ownerDb
          .insertInto("person")
          .values({ login, full_name: login, status: "active" })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const [byLogin, bySubject, twinOne, twinTwo, ownLogin] = await Promise.all([
      person("login-matched"),
      person("subject-matched"),
      person("twin-one"),
      person("twin-two"),
      person("own-login"),
    ]);
    const identityAccount = (values: {
      external_id: string;
      login: string | null;
      person_id: string;
    }) =>
      tdb.ownerDb
        .insertInto("external_account")
        .values({ system_id: idpSystemId, created_by_dopusk: false, ...values })
        .execute();
    await Promise.all([
      identityAccount({
        external_id: "idp-sub-of-login",
        login: "idp.login",
        person_id: byLogin,
      }),
      identityAccount({
        external_id: "idp-sub-of-subject",
        login: "idp.subject",
        person_id: bySubject,
      }),
      identityAccount({ external_id: "idp-sub-twin-1", login: "shared.login", person_id: twinOne }),
      identityAccount({ external_id: "idp-sub-twin-2", login: "shared.login", person_id: twinTwo }),
      identityAccount({ external_id: "idp-sub-own", login: "own-login", person_id: ownLogin }),
    ]);

    await applySystemSnapshot(tdb.appDb, {
      systemId: gitlabSystemId,
      systemCode: "gitlab-main",
      identitySystemCode: "keycloak-idp",
      identityAccountField: "login",
      membersByGroup: new Map(),
      objects: [
        {
          kind: "account",
          externalId: "9101",
          name: "gl-one",
          attrs: { login: "gl-one", externUid: "idp.login" },
        },
        // The subject of an identity account names nobody in this mode.
        {
          kind: "account",
          externalId: "9102",
          name: "gl-two",
          attrs: { login: "gl-two", externUid: "idp-sub-of-subject" },
        },
        {
          kind: "account",
          externalId: "9103",
          name: "gl-three",
          attrs: { login: "gl-three", externUid: "shared.login" },
        },
        // The login of the GitLab account itself names nobody, as in the default mode.
        { kind: "account", externalId: "9104", name: "own-login", attrs: { login: "own-login" } },
      ],
      clock: new ManualClock("2026-08-01T15:00:00.000Z"),
    });

    const linked = await tdb.ownerDb
      .selectFrom("external_account")
      .select(["external_id", "person_id"])
      .where("system_id", "=", gitlabSystemId)
      .where("external_id", "in", ["9101", "9102", "9103", "9104"])
      .execute();
    expect(Object.fromEntries(linked.map((row) => [row.external_id, row.person_id]))).toEqual({
      9101: byLogin,
      9102: null,
      9103: null,
      9104: null,
    });
  });

  it("ignores disabled IdP accounts, rejects unlinked-login collisions, and folds case/whitespace when matching extern_uid by login", async () => {
    const disabledAt = new Date("2026-07-01T00:00:00.000Z");
    const person = async (
      login: string,
      status: "active" | "disabled" = "active",
    ): Promise<string> =>
      (
        await tdb.ownerDb
          .insertInto("person")
          .values({
            login,
            full_name: login,
            status,
            ...(status === "disabled" ? { disabled_at: disabledAt } : {}),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const [
      formerSolo,
      formerReused,
      newActiveHolder,
      linkedBeforeUnlinked,
      mixedCasePerson,
      caseTwinA,
      caseTwinB,
    ] = await Promise.all([
      person("former-solo", "disabled"),
      person("former-reused", "disabled"),
      person("new-active-holder"),
      person("linked-before-unlinked"),
      person("mixed-case-person"),
      person("case-twin-a"),
      person("case-twin-b"),
    ]);
    const identityAccount = (values: {
      external_id: string;
      login: string | null;
      person_id: string | null;
      disabled_at?: Date | null;
    }) =>
      tdb.ownerDb
        .insertInto("external_account")
        .values({ system_id: idpSystemId, created_by_dopusk: false, ...values })
        .execute();
    await Promise.all([
      identityAccount({
        external_id: "idp-former-solo",
        login: "reused.solo",
        person_id: formerSolo,
        disabled_at: disabledAt,
      }),
      identityAccount({
        external_id: "idp-former-reused",
        login: "reused.taken",
        person_id: formerReused,
        disabled_at: disabledAt,
      }),
      identityAccount({
        external_id: "idp-new-active",
        login: "reused.taken",
        person_id: newActiveHolder,
        disabled_at: null,
      }),
      identityAccount({
        external_id: "idp-linked-holder",
        login: "colliding.login",
        person_id: linkedBeforeUnlinked,
        disabled_at: null,
      }),
      identityAccount({
        external_id: "idp-unlinked-twin",
        login: "colliding.login",
        person_id: null,
        disabled_at: null,
      }),
      identityAccount({
        external_id: "idp-mixed-case",
        login: "  Mixed.User  ",
        person_id: mixedCasePerson,
        disabled_at: null,
      }),
      identityAccount({
        external_id: "idp-case-twin-a",
        login: "Case.Twin",
        person_id: caseTwinA,
        disabled_at: null,
      }),
      identityAccount({
        external_id: "idp-case-twin-b",
        login: "case.twin",
        person_id: caseTwinB,
        disabled_at: null,
      }),
    ]);

    await applySystemSnapshot(tdb.appDb, {
      systemId: gitlabSystemId,
      systemCode: "gitlab-main",
      identitySystemCode: "keycloak-idp",
      identityAccountField: "login",
      membersByGroup: new Map(),
      objects: [
        {
          kind: "account",
          externalId: "9201",
          name: "gl-reused-solo",
          attrs: { login: "gl-reused-solo", externUid: "reused.solo" },
        },
        {
          kind: "account",
          externalId: "9202",
          name: "gl-reused-taken",
          attrs: { login: "gl-reused-taken", externUid: "reused.taken" },
        },
        {
          kind: "account",
          externalId: "9203",
          name: "gl-colliding",
          attrs: { login: "gl-colliding", externUid: "colliding.login" },
        },
        {
          kind: "account",
          externalId: "9204",
          name: "gl-mixed",
          attrs: { login: "gl-mixed", externUid: "mixed.user" },
        },
        {
          kind: "account",
          externalId: "9205",
          name: "gl-case-twin",
          attrs: { login: "gl-case-twin", externUid: "case.twin" },
        },
      ],
      clock: new ManualClock("2026-08-01T15:30:00.000Z"),
    });

    const linked = await tdb.ownerDb
      .selectFrom("external_account")
      .select(["external_id", "person_id"])
      .where("system_id", "=", gitlabSystemId)
      .where("external_id", "in", ["9201", "9202", "9203", "9204", "9205"])
      .execute();
    expect(Object.fromEntries(linked.map((row) => [row.external_id, row.person_id]))).toEqual({
      9201: null,
      9202: newActiveHolder,
      9203: null,
      9204: mixedCasePerson,
      9205: null,
    });
  });

  it("saves and retrieves system favicon and exposes admin system summary without secrets", async () => {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_AUTH_SECRET: "test-session-secret-value",
        DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-client-secret",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_TEST_SECRET: "super-secret-kc-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk",
          "    secrets:",
          "      clientSecretEnv: KC_TEST_SECRET",
          "",
        ].join("\n"),
      },
    );

    await expect(getSystemIcon(tdb.appDb, REGULAR_ACTOR, "keycloak-idp")).rejects.toThrow(AppError);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const iconAt = new Date("2026-08-01T13:00:00.000Z");
    await saveSystemFavicon(tdb.appDb, {
      systemId: idpSystemId,
      icon: pngBytes,
      iconType: "image/png",
      iconAt,
    });

    const icon = await getSystemIcon(tdb.appDb, REGULAR_ACTOR, "keycloak-idp");
    expect(icon.iconType).toBe("image/png");
    expect(icon.iconAt.toISOString()).toBe("2026-08-01T13:00:00.000Z");
    expect(Array.from(icon.icon)).toEqual(Array.from(pngBytes));

    await tdb.ownerDb
      .insertInto("outbox_task")
      .values([
        {
          operation: "check_connection",
          system_id: idpSystemId,
          idempotency_key: "hist-check-1",
          status: "done",
          attempts: 1,
          result: JSON.stringify({
            ok: true,
            checkedAt: "2026-08-01T12:00:00.000Z",
          }),
          finished_at: new Date("2026-08-01T12:00:00.000Z"),
        },
        {
          operation: "check_connection",
          system_id: idpSystemId,
          idempotency_key: "hist-check-2",
          status: "failed",
          attempts: 1,
          result: JSON.stringify({ kind: "retryable", code: "system_unavailable" }),
          last_error: "Connection failed with super-secret-kc-value",
          finished_at: new Date("2026-08-01T12:30:00.000Z"),
        },
      ])
      .execute();

    const adminList = await listAdminSystems(tdb.appDb, ADMIN_ACTOR, config);
    expect(adminList.items).toHaveLength(1);
    expect(adminList.items[0]?.code).toBe("keycloak-idp");
    expect(adminList.items[0]?.iconAt).toBe("2026-08-01T13:00:00.000Z");
    expect(adminList.items[0]?.lastCheck).toEqual({
      ok: false,
      checkedAt: "2026-08-01T12:30:00.000Z",
      error: { code: "system_unavailable" },
      missingPermissions: [],
      warnings: [],
    });
    expect(JSON.stringify(adminList)).not.toContain("super-secret-kc-value");
  });

  it("returns Tailscale diagnostics in the last connection check", async () => {
    const config = loadConfig(
      {},
      {
        yaml: `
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
  identitySystem: keycloak-idp
systems:
  - code: keycloak-idp
    name: Keycloak IdP
    type: keycloak
  - code: tailnet
    name: Tailnet
    type: tailscale
    connection:
      oauthClientId: example-client
`,
      },
    );
    const { id } = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "tailnet", name: "Tailnet", connector_type: "tailscale", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const checkedAt = "2026-08-02T12:00:00.000Z";

    const checks: SystemLastCheck[] = [
      { ok: true, checkedAt, warnings: ["policy_group_missing", "policy_externally_managed"] },
      {
        ok: false,
        checkedAt,
        error: { code: "system_denied" },
        missingPermissions: ["policy_manage", "users_manage"],
        warnings: ["policy_read_only"],
      },
      {
        ok: false,
        checkedAt,
        error: { code: "system_denied" },
        missingPermissions: ["policy_view"],
        warnings: ["response_forbidden"],
      },
    ];
    for (const [index, check] of checks.entries()) {
      await tdb.ownerDb
        .insertInto("outbox_task")
        .values({
          operation: "check_connection",
          system_id: id,
          idempotency_key: `tailnet-check-${index}`,
          status: "done",
          attempts: 1,
          result: JSON.stringify(check),
          finished_at: new Date(checkedAt),
        })
        .execute();

      const response = adminSystemsListResponseSchema.parse(
        await listAdminSystems(tdb.appDb, ADMIN_ACTOR, config),
      );
      expect(response.items.find((item) => item.code === "tailnet")?.lastCheck).toEqual(check);
    }
  });

  it("returns the codes of the last connection check, drops an unknown warning code and rejects a stored result without the others", async () => {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_AUTH_SECRET: "test-session-secret-value",
        DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-client-secret",
        DOPUSK_DATABASE_URL: tdb.appUrl,
      },
      {
        profile: "api",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "  - code: gitlab-main",
          "    name: GitLab Main",
          "    type: gitlab",
          "    connection:",
          "      baseUrl: https://gitlab.example.com",
          "",
        ].join("\n"),
      },
    );

    const insertCheck = (values: {
      idempotency_key: string;
      status: string;
      result: string;
      last_error?: string;
    }) =>
      tdb.ownerDb
        .insertInto("outbox_task")
        .values({
          operation: "check_connection",
          system_id: gitlabSystemId,
          attempts: 1,
          finished_at: new Date("2026-08-02T12:00:00.000Z"),
          ...values,
        })
        .execute();
    const lastCheck = async () =>
      (await listAdminSystems(tdb.appDb, ADMIN_ACTOR, config)).items.find(
        (item) => item.code === "gitlab-main",
      )?.lastCheck;

    await insertCheck({
      idempotency_key: "code-check-denied",
      status: "done",
      result: JSON.stringify({
        ok: false,
        reachable: true,
        missingPermissions: ["api"],
        warnings: ["token_details_unavailable"],
        checkedAt: "2026-08-02T12:00:00.000Z",
        error: { code: "system_denied" },
      }),
    });
    expect(await lastCheck()).toEqual({
      ok: false,
      checkedAt: "2026-08-02T12:00:00.000Z",
      error: { code: "system_denied" },
      missingPermissions: ["api"],
      warnings: ["token_details_unavailable"],
    });

    await insertCheck({
      idempotency_key: "code-check-retrying",
      status: "failed",
      result: JSON.stringify({ kind: "retryable", code: "system_unavailable" }),
      last_error: "fetch failed: super-secret-kc-value",
    });
    expect(await lastCheck()).toEqual({
      ok: false,
      checkedAt: "2026-08-02T12:00:00.000Z",
      error: { code: "system_unavailable" },
      missingPermissions: [],
      warnings: [],
    });

    await insertCheck({
      idempotency_key: "code-check-passed",
      status: "done",
      result: JSON.stringify({
        ok: true,
        reachable: true,
        missingPermissions: [],
        warnings: ["version_unsupported"],
        checkedAt: "2026-08-02T12:03:00.000Z",
      }),
    });
    expect(await lastCheck()).toEqual({
      ok: true,
      checkedAt: "2026-08-02T12:03:00.000Z",
      warnings: ["version_unsupported"],
    });

    await insertCheck({
      idempotency_key: "code-check-prose-warning",
      status: "done",
      result: JSON.stringify({
        ok: true,
        warnings: ["version_unsupported", "Keycloak realm main not found"],
        checkedAt: "2026-08-02T12:06:00.000Z",
      }),
    });
    expect(await lastCheck()).toEqual({
      ok: true,
      checkedAt: "2026-08-02T12:06:00.000Z",
      warnings: ["version_unsupported"],
    });

    for (const [key, status, result] of [
      ["uncoded", "done", { ok: false, reachable: true, missingPermissions: [], warnings: [] }],
      [
        "unknown-permission",
        "done",
        {
          ok: false,
          error: { code: "system_denied" },
          missingPermissions: ["groups:view"],
          warnings: [],
        },
      ],
      ["failed-uncoded", "failed", { kind: "retryable" }],
    ] as const) {
      await insertCheck({
        idempotency_key: `code-check-${key}`,
        status,
        result: JSON.stringify(result),
      });
      await expect(lastCheck()).rejects.toMatchObject({ code: "internal" });
    }
  });
});
