import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { ExternalMember, ExternalObject } from "@dopusk/connector-kit";
import type { ImportMemberOrphan } from "@dopusk/contract";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  type Json,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  applyMemberImport,
  applySystemSnapshot,
  createOutbox,
  decideGovernanceRequest,
  getSettingsState,
  previewMemberImport,
  updateAdminSettings,
} from "../../src/index";
import { holdTransaction, openNamedDb, waitForLockWait } from "../locks";

const ADMIN: Actor = {
  kind: "user",
  userId: "members-admin",
  personId: 1,
  login: "members.admin",
  role: "admin",
  locale: "en",
};

const USER: Actor = { ...ADMIN, userId: "members-user", personId: 2, role: "user" };

const clock = new ManualClock("2026-10-01T10:00:00.000Z");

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
      import:
        excludeAccounts:
          - svc-connector
        serviceAccounts:
          - svc-bot
        externalAccounts:
          - partner.user
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
  - code: kubernetes
    name: Kubernetes
    type: kubernetes
    connection:
      server: https://kubernetes.example.com
      subject: { prefix: "oidc:" }
      scope: { namespaces: [team] }
      levels: [team-viewer, team-developer, team-admin]
  - code: headscale
    name: Headscale
    type: headscale
    connection:
      baseUrl: https://headscale.example.com
      scope:
        groups: [staff]
  - code: tailscale
    name: Tailscale
    type: tailscale
    connection:
      oauthClientId: example-client
      scope:
        groups: [staff]
`;

interface SeedAccount {
  id: string;
  login: string;
  email?: string;
  emailVerified?: boolean;
  enabled?: boolean;
  level?: string;
}

const ACCOUNTS: SeedAccount[] = [
  { id: "u-a", login: "alice", email: "alice@example.com" },
  { id: "u-b", login: "bob", email: "bob@example.com" },
  { id: "u-c", login: "carol.admin", email: "carol@example.com" },
  { id: "u-d", login: "svc-bot", email: "svc.bot@example.com" },
  { id: "u-e", login: "partner.user", email: "partner.user@example.com" },
  { id: "u-f", login: "svc-connector", email: "svc.connector@example.com" },
  { id: "u-g", login: "gina", email: "gina@example.com" },
  { id: "u-h", login: "hank", email: "hank@example.com" },
  { id: "u-i", login: "ivan", email: "ivan@example.com", enabled: false },
  { id: "u-j", login: "jack" },
  { id: "u-k", login: "kim.second", email: "kim@example.com" },
];

const ORPHANS: ImportMemberOrphan[] = [
  { entitlementId: 0, externalId: "u-i", login: "ivan", reason: "disabled" },
  { entitlementId: 0, externalId: "u-j", login: "jack", reason: "no_email" },
];

const GROUP = "/import/people";

describe("core member import: people resolution", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let config: AppConfig;
  let keycloakSystemId: string;
  let peopleId: number;
  let emptyId: number;
  let gitlabId: number;
  let bobId: string;
  let carolId: string;
  let ginaId: string;
  let options: { config: AppConfig; clock: ManualClock };

  const insertPerson = (login: string, email: string | null, kind = "employee") =>
    db
      .insertInto("person")
      .values({ login, full_name: login, email, kind, status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();

  const insertAccess = async (systemId: string, code: string, object: string) =>
    Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code,
            name: code,
            external_ref: JSON.stringify({ object }),
            reconcile_mode: "off",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "members-import-session-secret-32-bytes",
        DOPUSK_OIDC_CLIENT_SECRET: "members-import-oidc-secret-value",
      },
      { profile: "api", yaml: TEST_YAML },
    );
    options = { config, clock };
    await syncTargetSystems(db, config.systems);
    keycloakSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;
    const gitlabSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;

    // Existing people: the snapshot links accounts by a unique email, never by login.
    carolId = (await insertPerson("carol", "carol@example.com")).id;
    await db
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: "u-c2",
        login: "carol",
        person_id: carolId,
      })
      .execute();
    ginaId = (await insertPerson("gina", "gina.other@example.com")).id;
    await insertPerson("kim", "kim@example.com");
    await insertPerson("kim.admin", "kim@example.com", "legacy");

    peopleId = await insertAccess(keycloakSystemId, "import-people", GROUP);
    emptyId = await insertAccess(keycloakSystemId, "import-empty", "/import/empty");
    gitlabId = await insertAccess(gitlabSystemId, "gitlab-project", "project:demo");

    const objects: ExternalObject[] = [
      { kind: "group", externalId: GROUP, name: "Imported People", attrs: {} },
      ...ACCOUNTS.map((account) => ({
        kind: "account" as const,
        externalId: account.id,
        name: account.login,
        attrs: {
          login: account.login,
          enabled: account.enabled ?? true,
          emailVerified: account.emailVerified ?? true,
          ...(account.email !== undefined ? { email: account.email } : {}),
          ...(account.id === "u-a"
            ? { firstName: "Alice", lastName: "Example", title: "Engineer", team: "Platform" }
            : {}),
        },
      })),
    ];
    const members: ExternalMember[] = ACCOUNTS.map((account) => ({
      account: { externalId: account.id, login: account.login },
      attrs: {},
    }));
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects,
      membersByGroup: new Map([[GROUP, members]]),
      clock,
    });

    // Appeared after the snapshot: the import links the account by its unique email.
    bobId = (await insertPerson("bob", "bob@example.com")).id;
    // An account of the snapshot without its `external_account` row gets one on import.
    await db.deleteFrom("external_account").where("external_id", "=", "u-h").execute();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  // The account `gina` has no email match, while the login belongs to someone else.
  const peopleOrphans = (): ImportMemberOrphan[] => [
    ...ORPHANS.map((orphan) => ({ ...orphan, entitlementId: peopleId })),
    {
      entitlementId: peopleId,
      externalId: "u-g",
      login: "gina",
      reason: "possible_duplicate",
      candidate: { id: Number(ginaId), login: "gina", fullName: "gina" },
    },
  ];

  const preview = (ids: number[], actor: Actor | null = ADMIN) =>
    previewMemberImport(db, actor, ids, options);
  const apply = (ids: number[], actor: Actor | null = ADMIN) =>
    applyMemberImport(db, actor, ids, options);

  async function countRows(table: "person" | "access_grant" | "audit_event"): Promise<number> {
    const row = await db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  async function snapshotCounts() {
    const linked = await db
      .selectFrom("external_account")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("person_id", "is not", null)
      .executeTakeFirstOrThrow();
    const [people, grants, auditEvents] = await Promise.all([
      countRows("person"),
      countRows("access_grant"),
      countRows("audit_event"),
    ]);
    return { people, grants, linkedAccounts: Number(linked.n), auditEvents };
  }

  function detailsOf(event: { details: Json }): Record<string, unknown> {
    if (
      typeof event.details !== "object" ||
      event.details === null ||
      Array.isArray(event.details)
    ) {
      throw new Error("expected audit details object");
    }
    return event.details;
  }

  it("requires an admin and access items of one existing system", async () => {
    await expect(preview([peopleId], null)).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(apply([peopleId], null)).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(preview([peopleId], USER)).rejects.toMatchObject({ code: "forbidden" });
    await expect(apply([peopleId], USER)).rejects.toMatchObject({ code: "forbidden" });
    await expect(preview([peopleId, 999_999])).rejects.toMatchObject({ code: "not_found" });
    await expect(apply([999_999])).rejects.toMatchObject({ code: "not_found" });
    await expect(preview([peopleId, gitlabId])).rejects.toMatchObject({ code: "validation" });
    await expect(apply([gitlabId, peopleId])).rejects.toMatchObject({ code: "validation" });
  });

  it("previews grants to create, their terms and orphans without writing", async () => {
    const before = await snapshotCounts();
    const grants = [
      {
        entitlementId: peopleId,
        entitlementName: "import-people",
        count: 7,
        possibleDuplicates: 1,
        perpetual: true,
      },
      { entitlementId: emptyId, entitlementName: "import-empty", count: 0, perpetual: true },
    ];
    // Repeated access items are imported once.
    expect(await preview([peopleId, emptyId, peopleId])).toEqual({
      snapshotAt: "2026-10-01T10:00:00.000Z",
      snapshotMissing: false,
      grants,
      orphans: peopleOrphans(),
      newPeople: 6,
      termRange: { perpetualCount: 2 },
    });
    expect(await snapshotCounts()).toEqual(before);
  });

  it("creates people with the configured kinds, links accounts and skips orphans and excluded accounts", async () => {
    const report = await apply([peopleId, emptyId]);
    expect(report).toEqual({
      created: 7,
      skipped: 1,
      byEntitlement: [
        { entitlementId: peopleId, created: 7, skipped: 1 },
        { entitlementId: emptyId, created: 0, skipped: 0 },
      ],
      orphans: peopleOrphans(),
      emptyEntitlements: [emptyId],
    });

    const people = await db
      .selectFrom("person")
      .select(["id", "login", "full_name", "email", "kind", "title", "team", "status"])
      .execute();
    const byLogin = new Map(people.map((person) => [person.login, person]));
    expect([...byLogin.keys()].sort()).toEqual([
      "alice",
      "bob",
      "carol",
      "carol.admin",
      "gina",
      "hank",
      "kim",
      "kim.admin",
      "kim.second",
      "partner.user",
      "svc-bot",
    ]);
    expect(byLogin.get("alice")).toMatchObject({
      full_name: "Alice Example",
      email: "alice@example.com",
      kind: "employee",
      title: "Engineer",
      team: "Platform",
      status: "active",
    });
    // A second account of a person who already has one in the system.
    expect(byLogin.get("carol.admin")).toMatchObject({
      kind: "legacy",
      email: "carol@example.com",
    });
    // An email owned by two people is ambiguous: a new legacy person, never a wrong link.
    expect(byLogin.get("kim.second")).toMatchObject({ kind: "legacy", email: "kim@example.com" });
    expect(byLogin.get("svc-bot")).toMatchObject({ kind: "service" });
    expect(byLogin.get("partner.user")).toMatchObject({ kind: "guest" });
    expect(byLogin.get("hank")).toMatchObject({ kind: "employee" });
    expect(byLogin.get("bob")?.id).toBe(bobId);
    expect(byLogin.get("carol")?.id).toBe(carolId);

    const accounts = await db
      .selectFrom("external_account")
      .select(["external_id", "person_id", "created_by_dopusk"])
      .where("system_id", "=", keycloakSystemId)
      .execute();
    const loginOf = (personId: string | null) =>
      people.find((person) => person.id === personId)?.login ?? "-";
    expect(
      accounts.map((account) => `${account.external_id}=${loginOf(account.person_id)}`).sort(),
    ).toEqual([
      "u-a=alice",
      "u-b=bob",
      "u-c2=carol",
      "u-c=carol.admin",
      "u-d=svc-bot",
      "u-e=partner.user",
      "u-f=-",
      "u-g=-",
      "u-h=hank",
      "u-i=-",
      "u-j=-",
      "u-k=kim.second",
    ]);
    expect(accounts.every((account) => account.created_by_dopusk === false)).toBe(true);

    const grants = await db
      .selectFrom("access_grant")
      .selectAll()
      .where("entitlement_id", "=", String(peopleId))
      .execute();
    expect(grants).toHaveLength(7);
    for (const grant of grants) {
      expect(grant).toMatchObject({
        origin: "import",
        status: "active",
        request_item_id: null,
        expires_at: null,
        valid_from: clock.now(),
        revoke_reason: null,
      });
    }

    const accesses = await db
      .selectFrom("entitlement")
      .select(["id", "reconcile_mode", "revision"])
      .where("system_id", "=", keycloakSystemId)
      .orderBy("id", "asc")
      .execute();
    expect(accesses).toEqual([
      { id: String(peopleId), reconcile_mode: "observe", revision: 2 },
      { id: String(emptyId), reconcile_mode: "observe", revision: 2 },
    ]);

    const events = await db
      .selectFrom("audit_event")
      .select(["action", "object_type", "object_id", "correlation_id", "details"])
      .orderBy("id", "asc")
      .execute();
    expect(events).toHaveLength(10);
    expect(new Set(events.map((event) => event.correlation_id)).size).toBe(1);
    expect(events.every((event) => event.action === "import.applied")).toBe(true);
    expect(events.at(-1)?.object_type).toBe("target_system");
    expect(events.at(-1)?.details).toEqual({
      created: 7,
      skipped: 1,
      orphans: 3,
      emptyEntitlements: 1,
      entitlements: 2,
    });
    const grantEvents = events.filter((event) => event.object_type === "access_grant");
    expect(grantEvents.map((event) => detailsOf(event).personLogin)).toEqual([
      "alice",
      "bob",
      "carol.admin",
      "svc-bot",
      "partner.user",
      "hank",
      "kim.second",
    ]);
    expect(grantEvents.map((event) => detailsOf(event).personCreated)).toEqual([
      true,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(grantEvents[0]?.details).toMatchObject({
      system: "keycloak",
      entitlementId: peopleId,
      code: "import-people",
      externalId: "u-a",
      expiresAt: null,
    });
    const accessEvents = events.filter((event) => event.object_type === "entitlement");
    expect(accessEvents.map((event) => event.object_id)).toEqual([
      String(peopleId),
      String(emptyId),
    ]);
    expect(accessEvents[0]?.details).toEqual({
      system: "keycloak",
      code: "import-people",
      created: 7,
      skipped: 1,
      orphans: 3,
      empty: false,
      reconcileMode: { before: "off", after: "observe" },
      revision: 2,
    });
    expect(accessEvents[1]?.details).toMatchObject({ empty: true, created: 0 });
  });

  it("preserves the requested access order when approval is disabled", async () => {
    const first = await insertAccess(keycloakSystemId, "order-first", "/import/order-first");
    const second = await insertAccess(keycloakSystemId, "order-second", "/import/order-second");
    const result = await apply([second, first]);
    expect(result.byEntitlement.map((item) => item.entitlementId)).toEqual([second, first]);
    await db
      .deleteFrom("entitlement")
      .where("id", "in", [String(first), String(second)])
      .execute();
  });

  it("re-imports without duplicates, new people or mode changes", async () => {
    const before = await snapshotCounts();
    const report = await apply([peopleId, emptyId]);
    expect(report).toEqual({
      created: 0,
      skipped: 8,
      byEntitlement: [
        { entitlementId: peopleId, created: 0, skipped: 8 },
        { entitlementId: emptyId, created: 0, skipped: 0 },
      ],
      orphans: peopleOrphans(),
      emptyEntitlements: [emptyId],
    });
    expect(await snapshotCounts()).toEqual({ ...before, auditEvents: before.auditEvents + 3 });
    const accesses = await db
      .selectFrom("entitlement")
      .select(["reconcile_mode", "revision"])
      .where("system_id", "=", keycloakSystemId)
      .execute();
    expect(accesses).toEqual([
      { reconcile_mode: "observe", revision: 2 },
      { reconcile_mode: "observe", revision: 2 },
    ]);
  });

  it("creates a separate person for a possible duplicate once the admin confirms it", async () => {
    const before = await snapshotCounts();
    const confirmed = { ...options, createPossibleDuplicates: true };
    expect(await applyMemberImport(db, ADMIN, [peopleId], confirmed)).toEqual({
      created: 1,
      skipped: 8,
      byEntitlement: [{ entitlementId: peopleId, created: 1, skipped: 8 }],
      orphans: ORPHANS.map((orphan) => ({ ...orphan, entitlementId: peopleId })),
      emptyEntitlements: [],
    });
    expect(await snapshotCounts()).toMatchObject({
      people: before.people + 1,
      grants: before.grants + 1,
      linkedAccounts: before.linkedAccounts + 1,
    });
    const person = await db
      .selectFrom("external_account")
      .innerJoin("person", "person.id", "external_account.person_id")
      .select(["person.id", "person.login", "person.email", "person.kind"])
      .where("external_account.external_id", "=", "u-g")
      .executeTakeFirstOrThrow();
    expect(person).toMatchObject({ login: "gina-2", email: "gina@example.com", kind: "employee" });
    expect(await grantsOf(person.id)).toEqual([{ status: "active" }]);
    expect(await grantsOf(ginaId)).toEqual([]);
  });

  it("omits defaultDays from preview grants and termRange when perpetualDefault is restored to true", async () => {
    const first = await updateAdminSettings(
      db,
      ADMIN,
      {
        settings: {
          terms: { standard: { perpetualDefault: false, defaultDays: 90, maxDays: 180 } },
        },
        revision: 1,
      },
      { clock },
    );
    await updateAdminSettings(
      db,
      ADMIN,
      { settings: { terms: { standard: { perpetualDefault: true } } }, revision: first.revision },
      { clock },
    );

    expect(await preview([peopleId])).toEqual({
      snapshotAt: "2026-10-01T10:00:00.000Z",
      snapshotMissing: false,
      grants: [
        {
          entitlementId: peopleId,
          entitlementName: "import-people",
          count: 0,
          perpetual: true,
        },
      ],
      orphans: ORPHANS.map((orphan) => ({ ...orphan, entitlementId: peopleId })),
      termRange: { perpetualCount: 1 },
    });
  });

  async function gitlabSystemId(): Promise<string> {
    return (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function applyGitlabSnapshot(groups: Record<string, SeedAccount[]>): Promise<void> {
    const accounts = Object.values(groups).flat();
    await applySystemSnapshot(db, {
      systemId: await gitlabSystemId(),
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      objects: [
        ...Object.keys(groups).map((object) => ({
          kind: "group" as const,
          externalId: object,
          name: object,
          attrs: {},
        })),
        ...accounts.map((account) => ({
          kind: "account" as const,
          externalId: account.id,
          name: account.login,
          attrs: {
            login: account.login,
            enabled: account.enabled ?? true,
            ...(account.email !== undefined ? { email: account.email } : {}),
          },
        })),
      ],
      membersByGroup: new Map(
        Object.entries(groups).map(([object, members]) => [
          object,
          members.map((account) => ({
            account: { externalId: account.id, login: account.login },
            attrs: account.level !== undefined ? { level: account.level } : {},
          })),
        ]),
      ),
      clock,
    });
  }

  async function linkGitlabAccount(externalId: string, login: string, personId: string) {
    await db
      .insertInto("external_account")
      .values({
        system_id: await gitlabSystemId(),
        external_id: externalId,
        login,
        person_id: personId,
      })
      .execute();
  }

  const disable = (personId: string) =>
    db
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", personId)
      .execute();

  const grantsOf = (personId: string) =>
    db.selectFrom("access_grant").select("status").where("person_id", "=", personId).execute();

  it("skips members matched to a disabled person, by a linked account or by email", async () => {
    const linkedId = (await insertPerson("dis.linked", "dis.linked@example.com")).id;
    await linkGitlabAccount("g-linked", "dis.linked", linkedId);
    await disable(linkedId);
    await applyGitlabSnapshot({
      "project:demo": [
        { id: "g-linked", login: "dis.linked", email: "dis.linked@example.com" },
        { id: "g-email", login: "dis.email", email: "dis.email@example.com" },
        { id: "g-active", login: "still.active", email: "still.active@example.com" },
      ],
    });
    // Appeared after the snapshot, so only the import can match them by email.
    const emailId = (await insertPerson("dis.email", "dis.email@example.com")).id;
    await disable(emailId);
    const activeId = (await insertPerson("still.active", "still.active@example.com")).id;

    const previewed = await preview([gitlabId]);
    expect(previewed.grants).toEqual([
      expect.objectContaining({ entitlementId: gitlabId, count: 1 }),
    ]);

    const report = await apply([gitlabId]);
    expect(report).toMatchObject({
      created: 1,
      skipped: 2,
      byEntitlement: [{ entitlementId: gitlabId, created: 1, skipped: 2 }],
    });
    expect(await grantsOf(linkedId)).toEqual([]);
    expect(await grantsOf(emailId)).toEqual([]);
    expect(await grantsOf(activeId)).toEqual([{ status: "active" }]);
    const emailAccount = await db
      .selectFrom("external_account")
      .select("person_id")
      .where("external_id", "=", "g-email")
      .executeTakeFirstOrThrow();
    expect(emailAccount.person_id).toBeNull();
  });

  it("skips a linked member whose offboarding commits while the import waits for the person", async () => {
    const raceId = (await insertPerson("race.member", "race.member@example.com")).id;
    await linkGitlabAccount("g-race", "race.member", raceId);
    const raceAccessId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: await gitlabSystemId(),
            code: "gitlab-race",
            name: "gitlab-race",
            external_ref: JSON.stringify({ object: "project:race" }),
            reconcile_mode: "off",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );
    await applyGitlabSnapshot({
      "project:race": [{ id: "g-race", login: "race.member", email: "race.member@example.com" }],
    });

    const offboardDb = openNamedDb(tdb.appUrl, "members-offboard");
    const importDb = openNamedDb(tdb.appUrl, "members-import");
    let releaseOffboarding: () => void = () => {};
    const offboardingGate = new Promise<void>((resolve) => {
      releaseOffboarding = resolve;
    });
    let offboardingHolds: () => void = () => {};
    const offboardingReady = new Promise<void>((resolve) => {
      offboardingHolds = resolve;
    });
    // Offboarding locks the person and disables it before it locks the person's grants.
    const offboarding = offboardDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", raceId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await trx
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", raceId)
        .execute();
      offboardingHolds();
      await offboardingGate;
    });

    try {
      await offboardingReady;
      let importSettled = false;
      const imported = applyMemberImport(importDb, ADMIN, [raceAccessId], options).finally(() => {
        importSettled = true;
      });
      const wait = await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "members-import",
        blocker: "members-offboard",
        settled: () => importSettled,
      });
      releaseOffboarding();
      await offboarding;
      const report = await imported;

      expect(await grantsOf(raceId)).toEqual([]);
      expect(report).toMatchObject({ created: 0, skipped: 1 });
      expect(wait).toBe("waited");
    } finally {
      releaseOffboarding();
      await offboarding.catch(() => {});
      await offboardDb.destroy();
      await importDb.destroy();
    }
  });

  it("imports allowable GitLab member levels and reports members above the cap", async () => {
    const devAccessId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: await gitlabSystemId(),
            code: "gitlab-eng-core-dev",
            name: "gitlab-eng-core-dev",
            external_ref: JSON.stringify({
              object: "group:eng/core",
              level: "developer",
              maxLevel: "maintainer",
            }),
            reconcile_mode: "off",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    await applyGitlabSnapshot({
      "group:eng/core": [
        { id: "gl-dev", login: "gl.dev", email: "gl.dev@example.com", level: "developer" },
        { id: "gl-owner", login: "gl.owner", email: "gl.owner@example.com", level: "owner" },
        { id: "gl-guest", login: "gl.guest", email: "gl.guest@example.com", level: "guest" },
        {
          id: "gl-disabled",
          login: "gl.disabled",
          email: "gl.disabled@example.com",
          enabled: false,
          level: "developer",
        },
      ],
    });

    const expectedOrphans: ImportMemberOrphan[] = [
      {
        entitlementId: devAccessId,
        externalId: "gl-disabled",
        login: "gl.disabled",
        reason: "disabled",
      },
      {
        entitlementId: devAccessId,
        externalId: "gl-owner",
        login: "gl.owner",
        reason: "level_not_allowed",
      },
    ];

    expect(await preview([devAccessId])).toEqual({
      snapshotAt: "2026-10-01T10:00:00.000Z",
      snapshotMissing: false,
      grants: [
        {
          entitlementId: devAccessId,
          entitlementName: "gitlab-eng-core-dev",
          count: 2,
          perpetual: true,
        },
      ],
      orphans: expectedOrphans,
      newPeople: 2,
      termRange: { perpetualCount: 1 },
    });

    const report = await apply([devAccessId]);
    expect(report).toEqual({
      created: 2,
      skipped: 0,
      byEntitlement: [{ entitlementId: devAccessId, created: 2, skipped: 0 }],
      orphans: expectedOrphans,
      emptyEntitlements: [],
    });

    const grants = await db
      .selectFrom("access_grant")
      .innerJoin("person", "person.id", "access_grant.person_id")
      .select(["person.login", "access_grant.status", "access_grant.origin", "access_grant.level"])
      .orderBy("person.login")
      .where("access_grant.entitlement_id", "=", String(devAccessId))
      .execute();
    expect(grants).toEqual([
      { login: "gl.dev", status: "active", origin: "import", level: "developer" },
      { login: "gl.guest", status: "active", origin: "import", level: "guest" },
    ]);

    const skippedPeople = await db
      .selectFrom("person")
      .select("login")
      .where("email", "=", "gl.owner@example.com")
      .execute();
    expect(skippedPeople).toEqual([]);

    expect(await apply([devAccessId])).toEqual({
      created: 0,
      skipped: 2,
      byEntitlement: [{ entitlementId: devAccessId, created: 0, skipped: 2 }],
      orphans: expectedOrphans,
      emptyEntitlements: [],
    });
  });

  it("imports Kubernetes member levels using the ladder from the connection", async () => {
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "kubernetes")
      .executeTakeFirstOrThrow();
    const object = "ns:team";
    const access = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "kubernetes-team",
        name: "Kubernetes Team",
        external_ref: JSON.stringify({
          object,
          level: "team-viewer",
          maxLevel: "team-developer",
        }),
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const members = [
      { login: "team.dev", level: "team-developer" },
      { login: "team.admin", level: "team-admin" },
    ];
    await applySystemSnapshot(db, {
      systemId: system.id,
      systemCode: "kubernetes",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: object, name: "Team", attrs: {} },
        ...members.map(({ login }) => ({
          kind: "account" as const,
          externalId: `oidc:${login}`,
          name: login,
          attrs: { email: `${login}@example.com` },
        })),
      ],
      membersByGroup: new Map([
        [
          object,
          members.map(({ login, level }) => ({
            account: { externalId: `oidc:${login}`, login },
            attrs: { level },
          })),
        ],
      ]),
      clock,
    });

    const entitlementId = Number(access.id);
    for (const { login } of members) {
      const { id: personId } = await insertPerson(login, `${login}@example.com`);
      await db
        .updateTable("external_account")
        .set({ person_id: personId })
        .where("system_id", "=", system.id)
        .where("external_id", "=", `oidc:${login}`)
        .executeTakeFirstOrThrow();
    }

    const orphans = [
      {
        entitlementId,
        externalId: "oidc:team.admin",
        login: "team.admin",
        reason: "level_not_allowed",
      },
    ];
    expect(await preview([entitlementId])).toMatchObject({
      grants: [{ entitlementId, count: 1 }],
      orphans,
    });
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const boss = createApiBoss(tdb.appUrl);
    try {
      await boss.start();
      expect(
        await applyMemberImport(db, ADMIN, [entitlementId], {
          ...options,
          outbox: createOutbox({ boss }),
        }),
      ).toMatchObject({ created: 1, orphans });
    } finally {
      await boss.stop();
    }
    expect(
      await db
        .selectFrom("access_grant")
        .select("level")
        .where("entitlement_id", "=", access.id)
        .execute(),
    ).toEqual([{ level: "team-developer" }]);
  });

  it("does not link an unverified sign-in account to an existing person by email on import", async () => {
    const victimFalse = await insertPerson("victim.false", "victim.false@example.com");
    const victimOmitted = await insertPerson("victim.omitted", "victim.omitted@example.com");
    const unverifiedGroup = "/import/unverified";
    const accessId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: keycloakSystemId,
            code: "import-unverified-check",
            name: "import-unverified-check",
            external_ref: JSON.stringify({ object: unverifiedGroup }),
            reconcile_mode: "off",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    const unverifiedAccounts = [
      {
        id: "u-unv-false",
        login: "unv.false",
        email: "victim.false@example.com",
        emailVerified: false,
      },
      {
        id: "u-unv-omitted",
        login: "unv.omitted",
        email: "victim.omitted@example.com",
      },
    ];
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: unverifiedGroup, name: "Unverified", attrs: {} },
        ...unverifiedAccounts.map((account) => ({
          kind: "account" as const,
          externalId: account.id,
          name: account.login,
          attrs: {
            login: account.login,
            enabled: true,
            email: account.email,
            ...(account.emailVerified !== undefined
              ? { emailVerified: account.emailVerified }
              : {}),
          },
        })),
      ],
      membersByGroup: new Map([
        [
          unverifiedGroup,
          unverifiedAccounts.map((account) => ({
            account: { externalId: account.id, login: account.login },
            attrs: {},
          })),
        ],
      ]),
      clock,
    });

    const previewed = await preview([accessId]);
    expect(previewed.grants).toEqual([
      expect.objectContaining({ entitlementId: accessId, count: 2 }),
    ]);

    const report = await apply([accessId]);
    expect(report).toMatchObject({ created: 2, skipped: 0 });

    expect(await grantsOf(victimFalse.id)).toEqual([]);
    expect(await grantsOf(victimOmitted.id)).toEqual([]);

    const linkedAccounts = await db
      .selectFrom("external_account")
      .select(["external_id", "person_id"])
      .where("system_id", "=", keycloakSystemId)
      .where("external_id", "in", ["u-unv-false", "u-unv-omitted"])
      .execute();
    expect(linkedAccounts).toHaveLength(2);
    for (const row of linkedAccounts) {
      expect(row.person_id).not.toBeNull();
      expect(row.person_id).not.toBe(victimFalse.id);
      expect(row.person_id).not.toBe(victimOmitted.id);
    }
    const createdPersonIds = linkedAccounts
      .map((row) => row.person_id)
      .filter((id): id is string => id !== null);
    expect(createdPersonIds).toHaveLength(2);
    const createdPeople = await db
      .selectFrom("person")
      .select(["id", "email"])
      .where("id", "in", createdPersonIds)
      .execute();
    expect(createdPeople).toHaveLength(2);
    for (const person of createdPeople) {
      expect(person.email).toBeNull();
    }
  });

  it("holds a duplicate back in every access item and counts the confirmed person once", async () => {
    const systemId = await gitlabSystemId();
    const insertLevelAccess = async (code: string, object: string) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: systemId,
              code,
              name: code,
              external_ref: JSON.stringify({ object, level: "developer" }),
              reconcile_mode: "off",
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    const parentId = await insertLevelAccess("gitlab-dup-parent", "group:dup");
    const childId = await insertLevelAccess("gitlab-dup-child", "group:dup/sub");
    const ownerId = (await insertPerson("taken.login", "taken.owner@example.com")).id;
    const members = [
      { id: "g-dup", login: "taken.login", email: "dup@example.com", level: "developer" },
      { id: "g-fresh", login: "fresh.login", email: "fresh@example.com", level: "developer" },
    ];
    await applyGitlabSnapshot({ "group:dup": members, "group:dup/sub": members });

    const held = (entitlementId: number) => ({
      entitlementId,
      externalId: "g-dup",
      login: "taken.login",
      reason: "possible_duplicate" as const,
      candidate: { id: Number(ownerId), login: "taken.login", fullName: "taken.login" },
    });
    const previewed = await preview([parentId, childId]);
    expect(previewed.newPeople).toBe(1);
    expect(previewed.orphans).toEqual([held(parentId), held(childId)]);
    // Confirmation adds one grant: the child is covered by the parent grant.
    expect(
      previewed.grants.map((row) => [row.count, row.possibleDuplicates ?? 0, row.covered ?? 0]),
    ).toEqual([
      [1, 1, 0],
      [0, 0, 1],
    ]);

    const before = await countRows("person");
    expect(await apply([parentId, childId])).toMatchObject({
      created: 1,
      orphans: [held(parentId), held(childId)],
    });
    expect(await countRows("person")).toBe(before + 1);

    const confirmed = { ...options, createPossibleDuplicates: true };
    expect(await applyMemberImport(db, ADMIN, [parentId, childId], confirmed)).toMatchObject({
      created: 1,
      orphans: [],
    });
    expect(await countRows("person")).toBe(before + 2);
    expect(await grantsOf(ownerId)).toEqual([]);
  });

  it("completes an identity member import alongside a snapshot of the same person", async () => {
    const personId = (await insertPerson("snapshot.race", "snapshot.race@example.com")).id;
    const group = "/import/snapshot-race";
    const externalId = "snapshot-race-account";
    const accessId = await insertAccess(keycloakSystemId, "snapshot-race", group);
    await db
      .insertInto("external_account")
      .values({ system_id: keycloakSystemId, external_id: externalId, person_id: personId })
      .execute();
    const input = {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group" as const, externalId: group, name: group, attrs: {} },
        {
          kind: "account" as const,
          externalId,
          name: "snapshot.race",
          attrs: {
            login: "snapshot.race",
            email: "snapshot.race@example.com",
            emailVerified: true,
          },
        },
      ],
      membersByGroup: new Map([[group, [{ account: { externalId }, attrs: {} }]]]),
      clock,
    };
    await applySystemSnapshot(db, input);

    const blockerDb = openNamedDb(tdb.appUrl, "member-snapshot-blocker");
    const snapshotDb = openNamedDb(tdb.appUrl, "member-snapshot");
    const importDb = openNamedDb(tdb.appUrl, "member-snapshot-import");
    const blocker = holdTransaction(blockerDb, async (trx) => {
      await trx.selectFrom("person").select("id").where("id", "=", personId).forUpdate().execute();
    });
    let snapshotSettled = false;
    let importSettled = false;
    let snapshot: ReturnType<typeof applySystemSnapshot> | undefined;
    let imported: ReturnType<typeof applyMemberImport> | undefined;
    try {
      await blocker.held;
      snapshot = applySystemSnapshot(snapshotDb, input).finally(() => {
        snapshotSettled = true;
      });
      const snapshotResult = Promise.allSettled([snapshot]);
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "member-snapshot",
          blocker: "member-snapshot-blocker",
          settled: () => snapshotSettled,
        }),
      ).toBe("waited");
      imported = applyMemberImport(importDb, ADMIN, [accessId], options).finally(() => {
        importSettled = true;
      });
      const importResult = Promise.allSettled([imported]);
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "member-snapshot-import",
          blocker: "member-snapshot",
          settled: () => importSettled,
        }),
      ).toBe("waited");
      blocker.release();
      await blocker.done;
      expect(await snapshotResult).toMatchObject([{ status: "fulfilled" }]);
      expect(await importResult).toMatchObject([{ status: "fulfilled", value: { created: 1 } }]);
      expect(
        await db
          .selectFrom("access_grant")
          .select(["person_id", "status"])
          .where("entitlement_id", "=", String(accessId))
          .execute(),
      ).toEqual([{ person_id: personId, status: "active" }]);
    } finally {
      blocker.release();
      await Promise.allSettled([blocker.done, snapshot, imported]);
      await Promise.all([blockerDb.destroy(), snapshotDb.destroy(), importDb.destroy()]);
    }
  }, 30_000);

  it.each([
    { systemCode: "headscale", linkedLogin: "local@", unlinkedLogin: "pending@example.com" },
    {
      systemCode: "tailscale",
      linkedLogin: "existing@example.com",
      unlinkedLogin: "first-login@example.com",
    },
  ])(
    "imports a linked $systemCode policy member",
    async ({ systemCode, linkedLogin, unlinkedLogin }) => {
      const { id: systemId } = await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", systemCode)
        .executeTakeFirstOrThrow();
      const group = "group:staff";
      const accessId = await insertAccess(systemId, "staff", group);
      await db
        .insertInto("external_account")
        .values({ system_id: systemId, external_id: linkedLogin, person_id: carolId })
        .execute();

      // Stub the connector's policy snapshot at the worker-to-core boundary.
      await applySystemSnapshot(db, {
        systemId,
        systemCode,
        identitySystemCode: config.auth.identitySystem,
        objects: [
          { kind: "group", externalId: group, name: "staff", attrs: {} },
          {
            kind: "account",
            externalId: linkedLogin,
            name: linkedLogin,
            attrs: { login: linkedLogin },
          },
          {
            kind: "account",
            externalId: unlinkedLogin,
            name: unlinkedLogin,
            attrs: { email: unlinkedLogin, login: unlinkedLogin, registered: false },
          },
        ],
        membersByGroup: new Map([
          [
            group,
            [linkedLogin, unlinkedLogin].map((externalId) => ({
              account: { externalId },
              attrs: { level: "member" },
            })),
          ],
        ]),
        clock,
      });
      await insertPerson(`${systemCode}-unlinked`, unlinkedLogin);

      const previewed = await preview([accessId]);
      expect(previewed.grants).toMatchObject([{ entitlementId: accessId, count: 1 }]);
      const orphans: ImportMemberOrphan[] = [
        {
          entitlementId: accessId,
          externalId: unlinkedLogin,
          login: unlinkedLogin,
          reason: "no_email",
        },
      ];
      expect(previewed.orphans).toEqual(orphans);
      expect(await apply([accessId])).toMatchObject({ created: 1, skipped: 0, orphans });
      expect(await apply([accessId])).toMatchObject({ created: 0 });
      expect(
        await db
          .selectFrom("access_grant")
          .select(["person_id", "origin", "status"])
          .where("entitlement_id", "=", String(accessId))
          .execute(),
      ).toEqual([{ person_id: carolId, origin: "import", status: "active" }]);
    },
  );

  it("matches NFD and NFC account identifiers across import lists and protected accounts", async () => {
    const nfdExcl = "Jose\u0301.Excluded";
    const nfdSvc = "Jose\u0301.Service";
    const nfdLegacy = "Jose\u0301.Legacy";
    const nfdExternal = "Jose\u0301.External";
    const nfcSvc = nfdSvc.normalize("NFC");
    const nfcExternal = nfdExternal.normalize("NFC");
    const nfcProtected = "jos\u00e9.protected@example.com";
    const nfdProtected = "Jose\u0301.Protected@Example.COM";

    const unicodeConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "members-import-session-secret-32-bytes",
        DOPUSK_OIDC_CLIENT_SECRET: "members-import-oidc-secret-value",
      },
      {
        profile: "api",
        yaml: `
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
          - ${nfdExcl}
        serviceAccounts:
          - ${nfcSvc}
        legacyAccounts:
          - ${nfdLegacy}
        externalAccounts:
          - ${nfcExternal}
  - code: tailscale
    name: Tailscale
    type: tailscale
    connection:
      oauthClientId: example-client
      protectedAccounts:
        - ${nfcProtected}
      scope:
        groups: [unicode-protected]
`,
      },
    );
    const unicodeOptions = { config: unicodeConfig, clock };

    const group = "/import/unicode-lists";
    const keycloakAccessId = await insertAccess(keycloakSystemId, "unicode-lists", group);
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: group, name: "Unicode Lists", attrs: {} },
        {
          kind: "account",
          externalId: "u-nfd-excl",
          name: nfdExcl,
          attrs: {
            login: nfdExcl,
            enabled: true,
            emailVerified: true,
            email: "unicode.excl@example.com",
          },
        },
        {
          kind: "account",
          externalId: "u-nfd-svc",
          name: nfdSvc,
          attrs: {
            login: nfdSvc,
            enabled: true,
            emailVerified: true,
            email: "unicode.svc@example.com",
          },
        },
        {
          kind: "account",
          externalId: "u-nfd-legacy",
          name: nfdLegacy,
          attrs: {
            login: nfdLegacy,
            enabled: true,
            emailVerified: true,
            email: "unicode.legacy@example.com",
          },
        },
        {
          kind: "account",
          externalId: "u-nfd-ext",
          name: nfdExternal,
          attrs: {
            login: nfdExternal,
            enabled: true,
            emailVerified: true,
            email: "unicode.ext@example.com",
          },
        },
      ],
      membersByGroup: new Map([
        [
          group,
          [
            { account: { externalId: "u-nfd-excl", login: nfdExcl }, attrs: {} },
            { account: { externalId: "u-nfd-svc", login: nfdSvc }, attrs: {} },
            { account: { externalId: "u-nfd-legacy", login: nfdLegacy }, attrs: {} },
            { account: { externalId: "u-nfd-ext", login: nfdExternal }, attrs: {} },
          ],
        ],
      ]),
      clock,
    });

    const previewedKeycloak = await previewMemberImport(
      db,
      ADMIN,
      [keycloakAccessId],
      unicodeOptions,
    );
    expect(previewedKeycloak.grants).toMatchObject([{ entitlementId: keycloakAccessId, count: 3 }]);
    expect(previewedKeycloak.newPeople).toBe(3);

    const appliedKeycloak = await applyMemberImport(db, ADMIN, [keycloakAccessId], unicodeOptions);
    expect(appliedKeycloak).toMatchObject({ created: 3, skipped: 1, orphans: [] });

    const createdPeople = await db
      .selectFrom("person")
      .select(["login", "kind", "email"])
      .where("email", "in", [
        "unicode.excl@example.com",
        "unicode.svc@example.com",
        "unicode.legacy@example.com",
        "unicode.ext@example.com",
      ])
      .execute();
    const kindByEmail = new Map(createdPeople.map((p) => [p.email, p.kind]));
    expect(kindByEmail.get("unicode.excl@example.com")).toBeUndefined();
    expect(kindByEmail.get("unicode.svc@example.com")).toBe("service");
    expect(kindByEmail.get("unicode.legacy@example.com")).toBe("legacy");
    expect(kindByEmail.get("unicode.ext@example.com")).toBe("guest");

    const { id: tailscaleSystemId } = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "tailscale")
      .executeTakeFirstOrThrow();
    const tailscaleGroup = "group:unicode-protected";
    const tailscaleAccessId = await insertAccess(
      tailscaleSystemId,
      "unicode-protected",
      tailscaleGroup,
    );
    const tailscaleProtectedPersonId = (await insertPerson("unicode-protected", nfcProtected)).id;
    await db
      .insertInto("external_account")
      .values({
        system_id: tailscaleSystemId,
        external_id: nfdProtected,
        person_id: tailscaleProtectedPersonId,
      })
      .execute();
    await applySystemSnapshot(db, {
      systemId: tailscaleSystemId,
      systemCode: "tailscale",
      identitySystemCode: unicodeConfig.auth.identitySystem,
      objects: [
        { kind: "group", externalId: tailscaleGroup, name: "unicode-protected", attrs: {} },
        {
          kind: "account",
          externalId: nfdProtected,
          name: nfdProtected,
          attrs: { login: nfdProtected },
        },
      ],
      membersByGroup: new Map([
        [tailscaleGroup, [{ account: { externalId: nfdProtected }, attrs: { level: "member" } }]],
      ]),
      clock,
    });

    const previewedTailscale = await previewMemberImport(
      db,
      ADMIN,
      [tailscaleAccessId],
      unicodeOptions,
    );
    expect(previewedTailscale.grants).toMatchObject([
      { entitlementId: tailscaleAccessId, count: 0 },
    ]);
    expect(previewedTailscale.orphans).toEqual([]);
    const appliedTailscale = await applyMemberImport(
      db,
      ADMIN,
      [tailscaleAccessId],
      unicodeOptions,
    );
    expect(appliedTailscale).toMatchObject({ created: 0, skipped: 1, orphans: [] });
  });

  it("deduplicates equal firstName and lastName during member import while preserving explicit fullName", async () => {
    const dedupGroup = "/import/name-dedup";
    const dedupAccessId = await insertAccess(keycloakSystemId, "import-name-dedup", dedupGroup);
    const dedupAccounts: Array<{
      id: string;
      login: string;
      email: string;
      attrs: Record<string, unknown>;
      expectedFullName: string;
    }> = [
      {
        id: "u-nd-eq",
        login: "svc.equal",
        email: "svc.equal@example.com",
        attrs: { firstName: "svc-equal", lastName: "svc-equal" },
        expectedFullName: "svc-equal",
      },
      {
        id: "u-nd-case",
        login: "svc.case",
        email: "svc.case@example.com",
        attrs: { firstName: "  Svc-Case  ", lastName: "  SVC-CASE\t" },
        expectedFullName: "Svc-Case",
      },
      {
        id: "u-nd-ws",
        login: "svc.ws",
        email: "svc.ws@example.com",
        attrs: { firstName: "  Sync   Worker  ", lastName: "sync worker" },
        expectedFullName: "Sync Worker",
      },
      {
        id: "u-nd-diff",
        login: "maria.k",
        email: "maria.k@example.com",
        attrs: { firstName: "Maria", lastName: "Kuznetsova" },
        expectedFullName: "Maria Kuznetsova",
      },
      {
        id: "u-nd-first-only",
        login: "solo.first",
        email: "solo.first@example.com",
        attrs: { firstName: "SoloFirst", lastName: "   " },
        expectedFullName: "SoloFirst",
      },
      {
        id: "u-nd-last-only",
        login: "solo.last",
        email: "solo.last@example.com",
        attrs: { firstName: "", lastName: "SoloLast" },
        expectedFullName: "SoloLast",
      },
      {
        id: "u-nd-explicit",
        login: "svc.explicit",
        email: "svc.explicit@example.com",
        attrs: {
          fullName: "Explicit Label",
          firstName: "svc-explicit",
          lastName: "svc-explicit",
        },
        expectedFullName: "Explicit Label",
      },
      {
        id: "u-nd-blank-full",
        login: "svc.blankfull",
        email: "svc.blankfull@example.com",
        attrs: { fullName: "   ", firstName: "svc-blank", lastName: "SVC-BLANK" },
        expectedFullName: "svc-blank",
      },
    ];

    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: dedupGroup, name: "Name Dedup", attrs: {} },
        ...dedupAccounts.map((acc) => ({
          kind: "account" as const,
          externalId: acc.id,
          name: acc.login,
          attrs: {
            login: acc.login,
            email: acc.email,
            emailVerified: true,
            enabled: true,
            ...acc.attrs,
          },
        })),
      ],
      membersByGroup: new Map([
        [
          dedupGroup,
          dedupAccounts.map((acc) => ({
            account: { externalId: acc.id, login: acc.login },
            attrs: {},
          })),
        ],
      ]),
      clock,
    });

    const report = await apply([dedupAccessId]);
    expect(report).toMatchObject({ created: dedupAccounts.length, skipped: 0, orphans: [] });

    const createdPeople = await db
      .selectFrom("person")
      .select(["login", "full_name"])
      .where(
        "login",
        "in",
        dedupAccounts.map((acc) => acc.login),
      )
      .execute();
    const byLogin = new Map(createdPeople.map((person) => [person.login, person.full_name]));
    for (const acc of dedupAccounts) {
      expect(byLogin.get(acc.login)).toBe(acc.expectedFullName);
    }
  });

  it("keeps an all-members import pending until another admin approves", async () => {
    const group = "/governance-pending";
    const entitlementId = await insertAccess(keycloakSystemId, "governance-pending", group);
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: group, name: "Governance", attrs: {} },
        {
          kind: "account",
          externalId: "governance-user",
          name: "governance-user",
          attrs: {
            login: "governance-user",
            email: "governance.user@example.com",
            emailVerified: true,
          },
        },
      ],
      membersByGroup: new Map([
        [group, [{ account: { externalId: "governance-user" }, attrs: {} }]],
      ]),
      clock,
    });
    await db
      .insertInto("auth_user")
      .values({
        id: ADMIN.userId,
        name: ADMIN.login,
        email: "governance.admin@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: String(ADMIN.personId),
        locale: "en",
      })
      .execute();
    const reviewerPerson = await insertPerson(
      "governance.reviewer",
      "governance.reviewer@example.com",
    );
    const reviewer: Actor = {
      kind: "user",
      userId: "governance-reviewer",
      personId: Number(reviewerPerson.id),
      login: "governance.reviewer",
      role: "admin",
    };
    await db
      .insertInto("auth_user")
      .values({
        id: reviewer.userId,
        name: reviewer.login,
        email: "governance.reviewer@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: reviewerPerson.id,
        locale: "en",
      })
      .execute();
    await db
      .insertInto("setting")
      .values({
        key: "memberImportApproval",
        value: JSON.stringify("all"),
        revision: 1000,
        updated_by: String(ADMIN.personId),
        updated_at: clock.now(),
      })
      .onConflict((oc) =>
        oc.column("key").doUpdateSet({ value: JSON.stringify("all"), revision: 1000 }),
      )
      .execute();
    const requested = await applyMemberImport(db, ADMIN, [entitlementId], options);
    expect(requested).toHaveProperty("requestId");
    if (!("requestId" in requested)) throw new Error("Expected a pending request");
    await db
      .updateTable("entitlement")
      .set({ revision: 2 })
      .where("id", "=", String(entitlementId))
      .execute();
    await expect(applyMemberImport(db, ADMIN, [entitlementId], options)).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "already_requested" },
    });
    await db
      .updateTable("entitlement")
      .set({ revision: 1 })
      .where("id", "=", String(entitlementId))
      .execute();
    const grants = await db
      .selectFrom("access_grant")
      .select("id")
      .where("entitlement_id", "=", String(entitlementId))
      .execute();
    expect(grants).toEqual([]);
    const pending = await db
      .selectFrom("governance_request")
      .select("status")
      .where("kind", "=", "member_import")
      .executeTakeFirstOrThrow();
    expect(pending.status).toBe("pending");
    const settingsRevision = (await getSettingsState(db)).revision;
    await updateAdminSettings(
      db,
      ADMIN,
      { revision: settingsRevision, settings: { memberImportApproval: "off" } },
      { clock },
    );
    const governance = {
      clock,
      memberImport: options,
      panelSystems: { enabled: false, allowedHosts: [] },
      catalog: {
        config,
        clock,
        schemas: {},
        outbox: {
          enqueue: async () => {
            throw new Error("Unexpected enqueue");
          },
        },
        notify: async () => {},
      },
    };
    await expect(
      decideGovernanceRequest(db, ADMIN, requested.requestId, "approve", {}, governance),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });
    const unrelated = await insertPerson(
      "unrelated.governance",
      "unrelated.governance@example.com",
    );
    await db
      .updateTable("person")
      .set({ full_name: "Unrelated renamed" })
      .where("id", "=", unrelated.id)
      .execute();
    expect(
      (await decideGovernanceRequest(db, reviewer, requested.requestId, "approve", {}, governance))
        .status,
    ).toBe("approved");
    const decisionAudit = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "governance.approved")
      .where("object_id", "=", String(requested.requestId))
      .executeTakeFirstOrThrow();
    expect(decisionAudit.details).toMatchObject({
      initiatedBy: ADMIN.personId,
      decidedBy: reviewer.personId,
      scope: { system: "keycloak", entitlementIds: [entitlementId], memberCount: 1 },
    });
    const applied = await db
      .selectFrom("access_grant")
      .select("id")
      .where("entitlement_id", "=", String(entitlementId))
      .execute();
    expect(applied).toHaveLength(1);

    await db
      .updateTable("setting")
      .set({ value: JSON.stringify("all") })
      .where("key", "=", "memberImportApproval")
      .execute();
    const levelId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: await gitlabSystemId(),
            code: "governance-level",
            name: "Level",
            reconcile_mode: "observe",
            external_ref: {
              object: "group:governance-level",
              level: "developer",
              maxLevel: "maintainer",
            },
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );
    await insertPerson("level-member", "level.member@example.com");
    const levelSnapshot = (level: string) =>
      applyGitlabSnapshot({
        "group:governance-level": [
          { id: "level-member", login: "level-member", email: "level.member@example.com", level },
        ],
      });
    await levelSnapshot("developer");
    const levelRequest = await applyMemberImport(db, ADMIN, [levelId], options);
    if (!("requestId" in levelRequest)) throw new Error("Expected level approval");
    await levelSnapshot("maintainer");
    await expect(
      decideGovernanceRequest(db, reviewer, levelRequest.requestId, "approve", {}, governance),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "stale_revision" },
    });
    expect(
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("entitlement_id", "=", String(levelId))
        .execute(),
    ).toEqual([]);
    await decideGovernanceRequest(db, ADMIN, levelRequest.requestId, "cancel", {}, governance);

    const linkedId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: await gitlabSystemId(),
            code: "governance-linked",
            name: "Linked",
            reconcile_mode: "observe",
            external_ref: {
              object: "group:governance-linked",
              level: "developer",
              maxLevel: "maintainer",
            },
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );
    const linkedSnapshot = () =>
      applyGitlabSnapshot({
        "group:governance-linked": [
          {
            id: "linked-member",
            login: "linked-member",
            email: "linked.member@example.com",
            level: "developer",
          },
        ],
      });
    await linkedSnapshot();
    const linkedPerson = await insertPerson("linked-member", "linked.member@example.com");
    const linkedRequest = await applyMemberImport(db, ADMIN, [linkedId], options);
    if (!("requestId" in linkedRequest)) throw new Error("Expected linked approval");
    await linkedSnapshot();
    expect(
      (
        await decideGovernanceRequest(
          db,
          reviewer,
          linkedRequest.requestId,
          "approve",
          {},
          governance,
        )
      ).status,
    ).toBe("approved");
    expect(
      await db
        .selectFrom("access_grant")
        .select("person_id")
        .where("entitlement_id", "=", String(linkedId))
        .execute(),
    ).toEqual([{ person_id: linkedPerson.id }]);

    const duplicateId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: await gitlabSystemId(),
            code: "governance-duplicate",
            name: "Duplicate",
            reconcile_mode: "observe",
            external_ref: {
              object: "group:governance-duplicate",
              level: "developer",
              maxLevel: "maintainer",
            },
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );
    const duplicate = await insertPerson("duplicate-member", "different@example.com");
    await applyGitlabSnapshot({
      "group:governance-duplicate": [
        {
          id: "duplicate-member",
          login: "duplicate-member",
          email: "new.duplicate@example.com",
          level: "developer",
        },
      ],
    });
    const duplicateRequest = await applyMemberImport(db, ADMIN, [duplicateId], options);
    if (!("requestId" in duplicateRequest)) throw new Error("Expected duplicate approval");
    await db
      .updateTable("person")
      .set({ full_name: "Renamed candidate" })
      .where("id", "=", duplicate.id)
      .execute();
    expect(
      (
        await decideGovernanceRequest(
          db,
          reviewer,
          duplicateRequest.requestId,
          "approve",
          {},
          governance,
        )
      ).status,
    ).toBe("approved");
    expect(
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("entitlement_id", "=", String(duplicateId))
        .execute(),
    ).toEqual([]);

    const holderGroup = "/governance-holder";
    const holderId = await insertAccess(keycloakSystemId, "governance-holder", holderGroup);
    const holderSnapshot = () =>
      applySystemSnapshot(db, {
        systemId: keycloakSystemId,
        systemCode: "keycloak",
        identitySystemCode: "keycloak",
        clock,
        objects: [
          { kind: "group", externalId: holderGroup, name: "Holder", attrs: {} },
          {
            kind: "account",
            externalId: "holder-account",
            name: "holder-account",
            attrs: {
              login: "holder-account",
              email: "holder.account@example.com",
              emailVerified: true,
            },
          },
        ],
        membersByGroup: new Map([
          [holderGroup, [{ account: { externalId: "holder-account" }, attrs: {} }]],
        ]),
      });
    await holderSnapshot();
    const holder = await insertPerson("holder-account", "holder.account@example.com");
    await db
      .insertInto("access_grant")
      .values({
        person_id: holder.id,
        entitlement_id: String(holderId),
        origin: "import",
        status: "active",
        valid_from: clock.now(),
        expires_at: null,
      })
      .execute();
    const holderRequest = await applyMemberImport(db, ADMIN, [holderId], options);
    if (!("requestId" in holderRequest)) throw new Error("Expected holder approval");
    await holderSnapshot();
    expect(
      (
        await decideGovernanceRequest(
          db,
          reviewer,
          holderRequest.requestId,
          "approve",
          {},
          governance,
        )
      ).status,
    ).toBe("approved");

    const ownGroup = "/governance-own";
    const otherGroup = "/governance-other";
    const ownId = await insertAccess(keycloakSystemId, "governance-own", ownGroup);
    const otherId = await insertAccess(keycloakSystemId, "governance-other", otherGroup);
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: ownGroup, name: "Own", attrs: {} },
        { kind: "group", externalId: otherGroup, name: "Other", attrs: {} },
        {
          kind: "account",
          externalId: "u-c2",
          name: "carol",
          attrs: { login: "carol", email: "carol@example.com", emailVerified: true },
        },
        {
          kind: "account",
          externalId: "other-account",
          name: "other",
          attrs: { login: "other", email: "other.import@example.com", emailVerified: true },
        },
      ],
      membersByGroup: new Map([
        [ownGroup, [{ account: { externalId: "u-c2" }, attrs: {} }]],
        [otherGroup, [{ account: { externalId: "other-account" }, attrs: {} }]],
      ]),
      clock,
    });
    await db
      .updateTable("external_account")
      .set({ person_id: String(ADMIN.personId) })
      .where("system_id", "=", keycloakSystemId)
      .where("external_id", "=", "u-c2")
      .execute();
    await db
      .updateTable("setting")
      .set({ value: JSON.stringify("own_account") })
      .where("key", "=", "memberImportApproval")
      .execute();
    const otherResult = await applyMemberImport(db, ADMIN, [otherId], options);
    expect(otherResult.created).toBe(1);
    const ownResult = await applyMemberImport(db, ADMIN, [ownId], options);
    expect(ownResult).toHaveProperty("requestId");
    if (!("requestId" in ownResult)) throw new Error("Expected own-account approval");
    const ownPending = await db
      .selectFrom("governance_request")
      .select("contains_own_account")
      .where("id", "=", String(ownResult.requestId))
      .executeTakeFirstOrThrow();
    expect(ownPending.contains_own_account).toBe(true);
    await db
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", String(ADMIN.personId))
      .execute();
    await expect(
      decideGovernanceRequest(db, reviewer, ownResult.requestId, "approve", {}, governance),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "stale_revision" } });
    await db
      .updateTable("person")
      .set({ status: "active", disabled_at: null })
      .where("id", "=", String(ADMIN.personId))
      .execute();
    expect(
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("entitlement_id", "=", String(ownId))
        .execute(),
    ).toEqual([]);
    expect(
      (await decideGovernanceRequest(db, ADMIN, ownResult.requestId, "cancel", {}, governance))
        .status,
    ).toBe("cancelled");
    const ownAgain = await applyMemberImport(db, ADMIN, [ownId], options);
    expect(ownAgain).toHaveProperty("requestId");
    if (!("requestId" in ownAgain)) throw new Error("Expected own-account approval");
    expect(
      (await decideGovernanceRequest(db, reviewer, ownAgain.requestId, "approve", {}, governance))
        .status,
    ).toBe("approved");
    expect(
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("entitlement_id", "=", String(ownId))
        .execute(),
    ).toHaveLength(1);
  });

  it("asks for approval when an import reaches a service identity the administrator owns", async () => {
    const group = "/governance-service";
    const entitlementId = await insertAccess(keycloakSystemId, "governance-service", group);
    const service = await db
      .insertInto("person")
      .values({
        login: "import.service",
        full_name: "Import Service",
        kind: "service",
        owner_id: String(ADMIN.personId),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { kind: "group", externalId: group, name: "Service", attrs: {} },
        {
          kind: "account",
          externalId: "service-account",
          name: "service-account",
          attrs: { login: "service-account" },
        },
      ],
      membersByGroup: new Map([
        [group, [{ account: { externalId: "service-account" }, attrs: {} }]],
      ]),
      clock,
    });
    await db
      .updateTable("external_account")
      .set({ person_id: service.id })
      .where("system_id", "=", keycloakSystemId)
      .where("external_id", "=", "service-account")
      .execute();
    await db
      .insertInto("setting")
      .values({
        key: "memberImportApproval",
        value: JSON.stringify("own_account"),
        revision: 1000,
        updated_by: String(ADMIN.personId),
        updated_at: clock.now(),
      })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify("own_account") }))
      .execute();

    const result = await applyMemberImport(db, ADMIN, [entitlementId], options);
    if (!("requestId" in result)) throw new Error("Expected own-account approval");
    const pending = await db
      .selectFrom("governance_request")
      .select("contains_own_account")
      .where("id", "=", String(result.requestId))
      .executeTakeFirstOrThrow();
    expect(pending.contains_own_account).toBe(true);
    expect(
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("entitlement_id", "=", String(entitlementId))
        .execute(),
    ).toEqual([]);
  });
});
