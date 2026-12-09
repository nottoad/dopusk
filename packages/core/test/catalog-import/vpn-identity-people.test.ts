import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  applyMemberImport,
  applySystemSnapshot,
  createOutbox,
  type OutboxService,
  previewMemberImport,
  type UserActor,
} from "../../src/index";

const clock = new ManualClock("2026-12-01T10:00:00.000Z");

const TEST_YAML = `
app:
  baseUrl: https://dopusk.example.test
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.test/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.test
      realm: main
      import:
        excludeAccounts:
          - svc.backup
  - code: partner
    name: Partner realm
    type: keycloak
    connection:
      baseUrl: https://partner.example.test
      realm: partner
  - code: gateway
    name: VPN Gateway
    type: vpn
    connection:
      agentUrl: https://gateway.example.test
      agentServerCertificates: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      agentClientCertificate: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      endpoints:
        wg:
          protocol: wireguard
          addressPool: 192.0.2.0/24
          publicAddress: vpn.example.test:51820
          routes:
            - 198.51.100.0/24
        awg:
          protocol: amneziawg
          addressPool: 198.51.100.0/24
          publicAddress: vpn.example.test:51821
          routes:
            - 203.0.113.0/24
`;

type Endpoint = "wg" | "awg";

interface SignInAccount {
  id: string;
  login: string;
  email?: string;
  attrs?: Record<string, unknown>;
}

interface Member {
  login: string;
  endpoints?: readonly Endpoint[];
  withoutAddress?: boolean;
}

describe("VPN member import creates people from sign-in accounts", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let boss: ReturnType<typeof createApiBoss>;
  let outbox: OutboxService;
  let config: AppConfig;
  let admin: UserActor;
  let wgId: number;
  let awgId: number;
  let devices = 0;

  const systemId = async (code: string) =>
    (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", code)
        .executeTakeFirstOrThrow()
    ).id;

  const insertPerson = (
    login: string,
    email: string,
    values: { kind?: "service"; status?: "disabled"; disabled_at?: Date } = {},
  ) =>
    db
      .insertInto("person")
      .values({
        login,
        full_name: `Person ${login}`,
        email,
        kind: "employee",
        status: "active",
        ...values,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

  const applyAccounts = async (systemCode: string, accounts: readonly SignInAccount[]) =>
    applySystemSnapshot(db, {
      systemId: await systemId(systemCode),
      systemCode,
      identitySystemCode: "keycloak",
      objects: accounts.map((account) => ({
        kind: "account" as const,
        externalId: account.id,
        name: account.login,
        attrs: {
          login: account.login,
          enabled: true,
          emailVerified: true,
          ...(account.email === undefined ? {} : { email: account.email }),
          ...account.attrs,
        },
      })),
      membersByGroup: new Map(),
      clock,
    });

  const applyGateway = async (members: readonly Member[]) => {
    const membersOf = (endpoint: Endpoint) =>
      members
        .filter((member) => (member.endpoints ?? ["wg"]).includes(endpoint))
        .map((member) => {
          devices += 1;
          return {
            account: { externalId: member.login, login: member.login },
            attrs: {
              devices: [
                {
                  publicKey: Buffer.alloc(32, devices).toString("base64"),
                  ...(member.withoutAddress ? {} : { address: `192.0.2.${devices}` }),
                  hasPsk: true,
                },
              ],
            },
          };
        });
    await applySystemSnapshot(db, {
      systemId: await systemId("gateway"),
      systemCode: "gateway",
      identitySystemCode: "keycloak",
      objects: (["wg", "awg"] as const).map((endpoint) => ({
        kind: "group" as const,
        externalId: endpoint,
        name: endpoint,
        attrs: { protocol: endpoint === "wg" ? "wireguard" : "amneziawg" },
      })),
      membersByGroup: new Map([
        ["wg", membersOf("wg")],
        ["awg", membersOf("awg")],
      ]),
      clock,
    });
  };

  const preview = (ids: readonly number[]) =>
    previewMemberImport(db, admin, ids, { config, clock, outbox });
  const apply = (ids: readonly number[], createPossibleDuplicates?: boolean) =>
    applyMemberImport(db, admin, ids, { config, clock, outbox, createPossibleDuplicates });

  const people = (...logins: string[]) =>
    db
      .selectFrom("person")
      .select(["login", "full_name", "email", "title", "team", "kind", "status"])
      .where("login", "in", logins)
      .orderBy("login")
      .execute();

  const accountsOf = async (login: string) =>
    db
      .selectFrom("external_account")
      .innerJoin("target_system", "target_system.id", "external_account.system_id")
      .innerJoin("person", "person.id", "external_account.person_id")
      .select(["target_system.code", "external_account.external_id", "external_account.login"])
      .where("person.login", "=", login)
      .orderBy("target_system.code")
      .execute();

  const holderOf = async (externalId: string) =>
    (
      await db
        .selectFrom("external_account")
        .leftJoin("person", "person.id", "external_account.person_id")
        .select("person.login")
        .where("external_account.external_id", "=", externalId)
        .executeTakeFirstOrThrow()
    ).login;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    await boss.start();
    outbox = createOutbox({ boss });
    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.test",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "vpn-identity-people-session-secret-32-bytes",
        DOPUSK_OIDC_CLIENT_SECRET: "vpn-identity-people-oidc-secret-value",
      },
      { profile: "api", yaml: TEST_YAML },
    );
    await syncTargetSystems(db, config.systems);
    const gateway = await systemId("gateway");
    const insertAccess = async (endpoint: Endpoint) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: gateway,
              code: `vpn-${endpoint}`,
              name: `vpn-${endpoint}`,
              external_ref: JSON.stringify({ object: endpoint }),
              reconcile_mode: "off",
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    wgId = await insertAccess("wg");
    awgId = await insertAccess("awg");
    const person = await insertPerson("vpn.admin", "vpn.admin@example.com");
    admin = {
      kind: "user",
      userId: "vpn-identity-admin",
      personId: Number(person.id),
      login: "vpn.admin",
      role: "admin",
      locale: "en",
    };
  }, 120_000);

  afterAll(async () => {
    await boss?.stop();
    await tdb?.stop();
  });

  it("creates one person from the sign-in account, links it and imports the memberships", async () => {
    await applyAccounts("keycloak", [
      {
        id: "kc-nina",
        login: "nina",
        email: "Nina.Park@example.com",
        attrs: { firstName: "Nina", lastName: "Park", title: "Engineer", team: "Core" },
      },
    ]);
    await applyGateway([{ login: "nina", endpoints: ["wg", "awg"] }]);

    const planned = await preview([wgId, awgId]);
    expect(planned.orphans).toEqual([]);
    expect(planned.newPeople).toBe(1);
    expect(planned.grants.map((grant) => grant.count)).toEqual([1, 1]);
    expect(await people("nina")).toEqual([]);

    expect(await apply([wgId, awgId])).toMatchObject({ created: 2, skipped: 0, orphans: [] });
    expect(await people("nina")).toEqual([
      {
        login: "nina",
        full_name: "Nina Park",
        email: "nina.park@example.com",
        title: "Engineer",
        team: "Core",
        kind: "employee",
        status: "active",
      },
    ]);
    expect(await accountsOf("nina")).toEqual([
      { code: "gateway", external_id: "nina", login: "nina" },
      { code: "keycloak", external_id: "kc-nina", login: "nina" },
    ]);
    const audits = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "import.applied")
      .where("object_type", "=", "access_grant")
      .orderBy("id")
      .execute();
    expect(audits.map(({ details }) => details)).toMatchObject([
      { personLogin: "nina", personCreated: true },
      { personLogin: "nina", personCreated: false },
    ]);

    expect(await apply([wgId, awgId])).toMatchObject({ created: 0, skipped: 2, orphans: [] });
  });

  it("leaves a member unmatched with the reason when no single sign-in account can be taken", async () => {
    const holder = await insertPerson("other.holder", "other.holder@example.com");
    await insertPerson("ivan", "ivan@example.com", {
      status: "disabled",
      disabled_at: clock.now(),
    });
    const account = (id: string, login: string, attrs?: Record<string, unknown>) => ({
      id,
      login,
      email: `${id}@example.com`,
      attrs,
    });
    const accounts = [
      account("kc-cased", "Pavel"),
      account("kc-off", "oleg", { enabled: false }),
      account("kc-locked", "lena"),
      account("kc-rita-1", "rita"),
      account("kc-rita-2", "Rita"),
      account("kc-taken", "boris"),
      account("kc-signed", "zoya"),
      account("kc-gone", "gleb"),
      account("kc-excluded", "svc.backup"),
      account("kc-token", "service-account-dopusk", { tokenAccount: true }),
      account("kc-ivan", "ivan"),
      { id: "kc-nomail", login: "mark" },
    ];
    await applyAccounts("keycloak", accounts);
    // The row of a deleted account stays behind; the latest snapshot decides.
    await applyAccounts(
      "keycloak",
      accounts.filter((entry) => entry.id !== "kc-gone"),
    );
    await applyAccounts("partner", [account("pt-yan", "yan")]);
    await db
      .updateTable("external_account")
      .set({ disabled_at: clock.now() })
      .where("external_id", "=", "kc-locked")
      .execute();
    await db
      .updateTable("external_account")
      .set({ person_id: holder.id })
      .where("external_id", "=", "kc-taken")
      .execute();
    const signedIn = await insertPerson("zoya.work", "zoya.work@example.com");
    await db
      .insertInto("auth_user")
      .values({
        id: "user-zoya",
        name: "Zoya",
        email: "zoya.work@example.com",
        person_id: signedIn.id,
        locale: "en",
      })
      .execute();
    await db
      .insertInto("auth_account")
      .values({
        id: "auth-zoya",
        user_id: "user-zoya",
        provider_id: "keycloak",
        account_id: "kc-signed",
      })
      .execute();

    const expected = {
      pavel: "idp_account_missing",
      oleg: "idp_account_disabled",
      lena: "idp_account_disabled",
      rita: "idp_account_ambiguous",
      boris: "idp_account_linked",
      zoya: "idp_account_linked",
      gleb: "idp_account_missing",
      yan: "idp_account_missing",
      "svc.backup": "idp_account_missing",
      "service-account-dopusk": "idp_account_missing",
      nobody: "idp_account_missing",
      ivan: "unlinked_account",
      mark: "no_email",
    };
    const logins = Object.keys(expected);
    await applyGateway(logins.map((login) => ({ login })));
    const reasons = (orphans: readonly { login?: string; reason: string }[]) =>
      Object.fromEntries(orphans.map((orphan) => [orphan.login, orphan.reason]));

    const planned = await preview([wgId]);
    expect(reasons(planned.orphans)).toEqual(expected);
    expect(planned.newPeople).toBeUndefined();
    expect(planned.grants[0]?.count).toBe(0);

    const report = await apply([wgId], true);
    expect(reasons(report.orphans)).toEqual(expected);
    expect(report.created).toBe(0);
    expect((await people(...logins)).map((person) => person.login)).toEqual(["ivan"]);
    expect(await holderOf("kc-taken")).toBe("other.holder");
    expect(await holderOf("kc-signed")).toBeNull();
  });

  it("holds back a duplicate by confirmed email or letter case until a separate person is confirmed", async () => {
    await applyAccounts("keycloak", [
      { id: "kc-sveta", login: "sveta", email: "sveta@example.com" },
      { id: "kc-timur", login: "timur", email: "timur@example.com" },
      { id: "kc-uma", login: "uma", email: "uma@example.com", attrs: { emailVerified: false } },
      { id: "kc-dana", login: "dana", email: "team@example.com" },
    ]);
    // Created after the snapshot, so nothing has linked these addresses to a sign-in account.
    const maiden = await insertPerson("s.ivanova", "sveta@example.com");
    const cased = await insertPerson("Timur", "t.old@example.com");
    await insertPerson("u.holder", "uma@example.com");
    await insertPerson("team.mailbox", "team@example.com", { kind: "service" });
    await applyGateway(["sveta", "timur", "uma", "dana"].map((login) => ({ login })));

    const held = [
      {
        entitlementId: wgId,
        externalId: "sveta",
        login: "sveta",
        reason: "possible_duplicate" as const,
        candidate: {
          id: Number(maiden.id),
          login: "s.ivanova",
          fullName: "Person s.ivanova",
        },
      },
      {
        entitlementId: wgId,
        externalId: "timur",
        login: "timur",
        reason: "possible_duplicate" as const,
        candidate: { id: Number(cased.id), login: "Timur", fullName: "Person Timur" },
      },
    ];
    const planned = await preview([wgId]);
    expect(planned.orphans).toEqual(held);
    expect(planned.newPeople).toBe(2);
    expect(planned.grants[0]).toMatchObject({ count: 2, possibleDuplicates: 2 });

    expect(await apply([wgId])).toMatchObject({ created: 2, orphans: held });
    expect(await people("sveta", "timur")).toEqual([]);
    expect(await holderOf("kc-sveta")).toBeNull();
    expect(await people("uma", "dana")).toMatchObject([
      { login: "dana", kind: "employee", email: "team@example.com" },
      { login: "uma", kind: "employee", email: null },
    ]);

    expect(await apply([wgId], true)).toMatchObject({ created: 2, orphans: [] });
    expect(await people("sveta", "timur")).toMatchObject([
      { login: "sveta", kind: "legacy", email: "sveta@example.com" },
      { login: "timur", kind: "employee", email: "timur@example.com" },
    ]);
    expect(await holderOf("kc-sveta")).toBe("sveta");
  });

  it("creates neither the person nor the link when the membership cannot be imported", async () => {
    await applyAccounts("keycloak", [{ id: "kc-vera", login: "vera", email: "vera@example.com" }]);
    await applyGateway([{ login: "vera", withoutAddress: true }]);

    await expect(apply([wgId])).rejects.toThrow();
    expect(await people("vera")).toEqual([]);
    expect(await holderOf("kc-vera")).toBeNull();
  });
});
