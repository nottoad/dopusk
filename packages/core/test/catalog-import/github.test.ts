import { afterAll, beforeAll, expect, test } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { ExternalMember, ExternalObject } from "@dopusk/connector-kit";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  type Actor,
  applyGroupImport,
  applyMemberImport,
  applySystemSnapshot,
  type CatalogImportOptions,
  getConnectorSchema,
  previewGroupImport,
  previewMemberImport,
} from "../../src/index";

const clock = new ManualClock("2026-12-03T08:00:00Z");
const systemCode = "github";
const team = (slug: string) => `team:example/${slug}`;
const linked = { externalId: "11", login: "linked" };
const invited = { externalId: "12", login: "invited" };
const disabledWithoutEmail = { externalId: "13", login: "disabled-no-email" };
const disabledWithEmail = { externalId: "14", login: "disabled-with-email" };

let testDatabase: TestDatabase;
let db: DopuskDatabase;
let config: AppConfig;
let actor: Actor;
let systemId: string;
let linkedPersonId: string;
let groupOptions: CatalogImportOptions;

async function insertPerson(login: string, email?: string): Promise<string> {
  const { id } = await db
    .insertInto("person")
    .values({ login, full_name: login, email, status: "active" })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

async function insertAccess(object: string): Promise<number> {
  const { id } = await db
    .insertInto("entitlement")
    .values({
      system_id: systemId,
      code: object,
      name: object,
      external_ref: JSON.stringify({ object, level: "member", maxLevel: "maintainer" }),
      reconcile_mode: "off",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return Number(id);
}

beforeAll(async () => {
  testDatabase = await createTestDatabase();
  db = testDatabase.appDb;
  config = loadConfig(
    { DOPUSK_ENV: "test", DOPUSK_DATABASE_URL: testDatabase.appUrl },
    {
      profile: "migrate",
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
  identitySystem: identity
systems:
  - code: identity
    name: Identity fixture
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
  - code: github
    name: GitHub fixture
    type: github
    connection:
      org: example
      clientId: Iv1.example
      scope:
        teams: [linked, invitations, levels, excluded-group, excluded-members, disabled]
      import:
        excludeTeams: [excluded-group, excluded-members]
`,
    },
  );
  await syncTargetSystems(db, config.systems);
  systemId = (
    await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", systemCode)
      .executeTakeFirstOrThrow()
  ).id;
  const connection = config.systems.find(({ code }) => code === systemCode)?.connection;
  const schema = getConnectorSchema("github", connection);
  if (!schema) throw new Error("Missing registered GitHub connector schema");
  groupOptions = { config, clock, schemas: { [systemCode]: schema } };
  actor = {
    kind: "user",
    userId: "import-admin",
    personId: Number(await insertPerson("import-admin")),
    login: "import-admin",
    role: "admin",
    locale: "en",
  };
  const accounts: Array<{ externalId: string; login: string; disabled: boolean; email?: string }> =
    [
      { ...linked, disabled: false },
      { ...invited, disabled: false },
      { ...disabledWithoutEmail, disabled: true },
      { ...disabledWithEmail, disabled: true, email: "disabled@example.com" },
    ];
  const accountObjects: ExternalObject[] = [];
  for (const { externalId, login, disabled, email } of accounts) {
    const personId = await insertPerson(login, email);
    if (externalId === linked.externalId) linkedPersonId = personId;
    await db
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: externalId,
        login,
        person_id: personId,
        disabled_at: disabled ? clock.now() : null,
      })
      .execute();
    accountObjects.push({
      kind: "account",
      externalId,
      name: login,
      attrs: { login, enabled: true, ...(email === undefined ? {} : { email }) },
    });
  }
  const membersByGroup = new Map<string, ExternalMember[]>([
    [team("linked"), [{ account: linked, attrs: { level: "member" } }]],
    [
      team("invitations"),
      [
        { account: linked, attrs: { level: "maintainer" } },
        { account: invited, attrs: { level: "member", state: "pending" } },
      ],
    ],
    [team("levels"), [{ account: linked, attrs: { level: "maintainer" } }]],
    [team("excluded-group"), [{ account: linked, attrs: { level: "member" } }]],
    [team("excluded-members"), [{ account: linked, attrs: { level: "member" } }]],
    [team("outside"), [{ account: linked, attrs: { level: "member" } }]],
    [
      team("disabled"),
      [disabledWithoutEmail, disabledWithEmail].map((account) => ({
        account,
        attrs: { level: "member" },
      })),
    ],
  ]);
  const groups: ExternalObject[] = [...membersByGroup.keys()].map((externalId) => ({
    kind: "group",
    externalId,
    name: externalId,
    attrs: {},
  }));
  await applySystemSnapshot(db, {
    systemId,
    systemCode,
    identitySystemCode: config.auth.identitySystem,
    objects: [...groups, ...accountObjects],
    membersByGroup,
    clock,
  });
}, 120_000);

afterAll(async () => {
  await testDatabase?.stop();
}, 60_000);

test("imports a linked account without an email in a regular system", async () => {
  const id = await insertAccess(team("linked"));
  const preview = await previewMemberImport(db, actor, [id], { config, clock });
  expect(preview.grants).toMatchObject([{ entitlementId: id, count: 1 }]);
  expect(preview.orphans).toEqual([]);
  expect(await applyMemberImport(db, actor, [id], { config, clock })).toMatchObject({ created: 1 });
  expect(
    await db
      .selectFrom("access_grant")
      .select(["person_id", "level"])
      .where("entitlement_id", "=", String(id))
      .execute(),
  ).toEqual([{ person_id: linkedPersonId, level: "member" }]);
});

test("omits pending invitations from group suggestions, counts and member import", async () => {
  const path = team("invitations");
  const groups = await previewGroupImport(db, actor, systemCode, groupOptions);
  const group = groups.groups.find((item) => item.path === path);
  expect(group).toMatchObject({ suggestedAccessLevel: "maintainer" });
  expect(group).toMatchObject({ members: 1 });
  const id = await insertAccess(path);
  const preview = await previewMemberImport(db, actor, [id], { config, clock });
  expect(preview.grants).toMatchObject([{ entitlementId: id, count: 1 }]);
  expect(await applyMemberImport(db, actor, [id], { config, clock })).toMatchObject({ created: 1 });
  expect(
    await db
      .selectFrom("access_grant")
      .select(["person_id", "level"])
      .where("entitlement_id", "=", String(id))
      .execute(),
  ).toEqual([{ person_id: linkedPersonId, level: "maintainer" }]);
});

test("previews supported levels and validates and persists the maximum level", async () => {
  const path = team("levels");
  const preview = await previewGroupImport(db, actor, systemCode, groupOptions);
  expect(preview.groups.find((group) => group.path === path)).toMatchObject({
    accessLevels: ["member", "maintainer"],
    suggestedAccessLevel: "maintainer",
  });
  const input = { system: systemCode, paths: [path] };
  await expect(
    applyGroupImport(db, actor, { ...input, maxAccessLevels: { [path]: "member" } }, groupOptions),
  ).rejects.toMatchObject({ code: "validation" });
  await expect(
    applyGroupImport(db, actor, { ...input, maxAccessLevels: { [path]: "owner" } }, groupOptions),
  ).rejects.toMatchObject({ code: "validation" });
  expect(
    await applyGroupImport(
      db,
      actor,
      { ...input, accessLevels: { [path]: "member" }, maxAccessLevels: { [path]: "maintainer" } },
      groupOptions,
    ),
  ).toMatchObject({ created: 1 });
  expect(
    await db
      .selectFrom("entitlement")
      .select("external_ref")
      .where("system_id", "=", systemId)
      .where(sql<string>`external_ref ->> 'object'`, "=", path)
      .executeTakeFirstOrThrow(),
  ).toEqual({ external_ref: { object: path, level: "member", maxLevel: "maintainer" } });
});

test("skips an excluded team in group preview and apply", async () => {
  const path = team("excluded-group");
  const preview = await previewGroupImport(db, actor, systemCode, groupOptions);
  expect(preview.groups.find((group) => group.path === path)).toMatchObject({ state: "excluded" });
  expect(
    await applyGroupImport(db, actor, { system: systemCode, paths: [path] }, groupOptions),
  ).toEqual({ created: 0, skipped: 1, disappeared: [] });
});

test.each(["excluded-members", "outside"])("blocks member import for team %s", async (slug) => {
  const id = await insertAccess(team(slug));
  await expect(previewMemberImport(db, actor, [id], { config, clock })).rejects.toMatchObject({
    code: "validation",
  });
  await expect(applyMemberImport(db, actor, [id], { config, clock })).rejects.toMatchObject({
    code: "validation",
  });
  expect(
    await db
      .selectFrom("entitlement")
      .select("reconcile_mode")
      .where("id", "=", String(id))
      .executeTakeFirstOrThrow(),
  ).toEqual({ reconcile_mode: "off" });
});

test("rejects disabled accounts with and without a snapshot email", async () => {
  const id = await insertAccess(team("disabled"));
  const orphans = [disabledWithoutEmail, disabledWithEmail].map((account) => ({
    entitlementId: id,
    ...account,
    reason: "disabled" as const,
  }));
  const preview = await previewMemberImport(db, actor, [id], { config, clock });
  expect(preview.grants).toMatchObject([{ entitlementId: id, count: 0 }]);
  expect(preview.orphans).toEqual(orphans);
  expect(await applyMemberImport(db, actor, [id], { config, clock })).toMatchObject({
    created: 0,
    orphans,
  });
});
