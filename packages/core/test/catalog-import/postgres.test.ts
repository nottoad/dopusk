import { afterAll, beforeAll, expect, test } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { ExternalMember, ExternalObject } from "@dopusk/connector-kit";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  applyGroupImport,
  applyMemberImport,
  applySystemSnapshot,
  getConnectorSchema,
  previewGroupImport,
  previewMemberImport,
} from "../../src/index";

const systemCode = "pg-dev";
const clock = new ManualClock("2026-12-03T08:00:00Z");
const roles = ["app_ro", "reports_ro", "former_ro"];
const accounts = [
  { name: "linked_user", canLogin: true, linked: true },
  { name: "unlinked_user", canLogin: true, linked: false },
  { name: "unlinked_with_twin", canLogin: true, linked: false },
  { name: "served_user", canLogin: true, linked: true },
  { name: "connector_user", canLogin: true, linked: true, tokenAccount: true },
  { name: "nested_group", canLogin: false, linked: true },
  { name: "disabled_account", canLogin: true, linked: true },
  { name: "disabled_person", canLogin: true, linked: true },
] as const;

let testDatabase: TestDatabase;
let db: DopuskDatabase;
let actor: Actor;
let config: AppConfig;
let systemId: string;
let reportsId: number;
let formerId: number;
let linkedPersonId: string;

function fixtureConfig(accounts: "personal" | "jit" = "personal"): AppConfig {
  return loadConfig(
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
      clientId: dopusk-service
  - code: ${systemCode}
    name: PostgreSQL fixture
    type: postgres
    connection:
      accounts: ${accounts}
      roles: [app_ro, reports_ro]
      protectedAccounts: [served_user]
    secrets:
      urlEnv: DOPUSK_PG_FIXTURE_URL
`,
    },
  );
}

function groupImportOptions(configuration = config) {
  const system = configuration.systems.find((entry) => entry.code === systemCode);
  const schema = system && getConnectorSchema(system.type, system.connection);
  if (!schema) throw new Error("Missing registered PostgreSQL connector schema");
  return { config: configuration, clock, schemas: { [systemCode]: schema } };
}

async function insertPerson(login: string, disabled = false) {
  return db
    .insertInto("person")
    .values({
      login,
      full_name: login,
      status: disabled ? "disabled" : "active",
      disabled_at: disabled ? clock.now() : null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
}

async function insertAccess(object: string): Promise<number> {
  const { id } = await db
    .insertInto("entitlement")
    .values({
      system_id: systemId,
      code: object,
      name: object,
      external_ref: JSON.stringify({ object }),
      reconcile_mode: "off",
      term_policy: "fixed",
      default_term_days: 4,
      max_term_days: 7,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return Number(id);
}

beforeAll(async () => {
  testDatabase = await createTestDatabase();
  db = testDatabase.appDb;
  config = fixtureConfig();
  await syncTargetSystems(db, config.systems);
  systemId = (
    await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", systemCode)
      .executeTakeFirstOrThrow()
  ).id;
  actor = {
    kind: "user",
    userId: "import-admin",
    personId: Number((await insertPerson("import_admin")).id),
    login: "import_admin",
    role: "admin",
    locale: "en",
  };
  await insertPerson("unlinked_with_twin");

  const objects: ExternalObject[] = roles.map((name) => ({
    kind: "group",
    externalId: name,
    name,
    attrs: {},
  }));
  const members: ExternalMember[] = [];
  for (const entry of accounts) {
    const { name, canLogin } = entry;
    objects.push({
      kind: "account",
      externalId: name,
      name,
      attrs: {
        login: name,
        canLogin,
        ...("tokenAccount" in entry ? { tokenAccount: true } : {}),
      },
    });
    members.push({
      account: { externalId: name, login: name },
      attrs: { canLogin, grantor: "snapshot_admin" },
    });
  }
  await applySystemSnapshot(db, {
    systemId,
    systemCode,
    identitySystemCode: config.auth.identitySystem,
    objects,
    membersByGroup: new Map([
      ["reports_ro", members],
      ["former_ro", members],
    ]),
    clock,
  });

  for (const { name, linked } of accounts) {
    if (!linked) continue;
    const { id } = await insertPerson(`person_${name}`, name === "disabled_person");
    if (name === "linked_user") linkedPersonId = id;
    await db
      .updateTable("external_account")
      .set({ person_id: id, disabled_at: name === "disabled_account" ? clock.now() : null })
      .where("system_id", "=", systemId)
      .where("external_id", "=", name)
      .execute();
  }
  reportsId = await insertAccess("reports_ro");
  formerId = await insertAccess("former_ro");
});

afterAll(async () => {
  await testDatabase?.stop();
});

test("imports only configured PostgreSQL groups from the snapshot", async () => {
  const options = groupImportOptions();
  const paths = previewGroupImport(db, actor, systemCode, options).then((preview) =>
    preview.groups.map(({ path }) => path),
  );
  await expect(paths).resolves.toEqual(["app_ro", "reports_ro"]);
  const input = { system: systemCode, paths: ["app_ro", "former_ro"] };
  expect(await applyGroupImport(db, actor, input, options)).toMatchObject({
    created: 1,
    disappeared: ["former_ro"],
  });
  expect(await applyGroupImport(db, actor, input, options)).toMatchObject({
    created: 0,
    skipped: 1,
    disappeared: ["former_ro"],
  });
  expect(
    await db
      .selectFrom("entitlement")
      .select(["external_ref", "is_requestable", "reconcile_mode"])
      .where("system_id", "=", systemId)
      .where("code", "=", "app-ro")
      .executeTakeFirst(),
  ).toEqual({ external_ref: { object: "app_ro" }, is_requestable: false, reconcile_mode: "off" });
});

test("imports linked PostgreSQL members without email and reports unlinked roles", async () => {
  const options = { config, clock };
  const expectedOrphans = ["unlinked_user", "unlinked_with_twin"].map((externalId) => ({
    entitlementId: reportsId,
    externalId,
    login: externalId,
    reason: "no_email" as const,
  }));
  const peopleBefore = await db.selectFrom("person").select("id").orderBy("id").execute();
  const preview = await previewMemberImport(db, actor, [reportsId], options);
  expect(preview.grants).toMatchObject([{ entitlementId: reportsId, count: 1, defaultDays: 4 }]);
  expect(preview.orphans).toEqual(expectedOrphans);

  expect(await applyMemberImport(db, actor, [reportsId], options)).toMatchObject({
    created: 1,
    skipped: 5,
    orphans: expectedOrphans,
  });
  expect(await applyMemberImport(db, actor, [reportsId], options)).toMatchObject({ created: 0 });
  expect(
    await db
      .selectFrom("access_grant")
      .select(["person_id", "origin", "status", "expires_at"])
      .where("entitlement_id", "=", String(reportsId))
      .execute(),
  ).toEqual([
    {
      person_id: linkedPersonId,
      origin: "import",
      status: "active",
      expires_at: new Date(clock.now().getTime() + 4 * 24 * 60 * 60 * 1000),
    },
  ]);
  expect(await db.selectFrom("person").select("id").orderBy("id").execute()).toEqual(peopleBefore);
  expect(
    await db
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", systemId)
      .where("external_id", "=", "unlinked_with_twin")
      .executeTakeFirst(),
  ).toEqual({ person_id: null });
  expect(
    await db
      .selectFrom("entitlement")
      .select("reconcile_mode")
      .where("id", "=", String(reportsId))
      .executeTakeFirst(),
  ).toEqual({ reconcile_mode: "observe" });
});

test("rejects member import outside the current role scope or on a JIT target", async () => {
  const options = { config, clock };
  await expect(previewMemberImport(db, actor, [formerId], options)).rejects.toMatchObject({
    code: "validation",
  });
  await expect(applyMemberImport(db, actor, [reportsId, formerId], options)).rejects.toMatchObject({
    code: "validation",
  });
  const jit = fixtureConfig("jit");
  await expect(
    previewGroupImport(db, actor, systemCode, groupImportOptions(jit)),
  ).rejects.toMatchObject({
    code: "validation",
  });
  await expect(
    applyMemberImport(db, actor, [reportsId], { config: jit, clock }),
  ).rejects.toMatchObject({
    code: "validation",
  });
  expect(
    await db
      .selectFrom("entitlement")
      .select("reconcile_mode")
      .where("id", "=", String(formerId))
      .executeTakeFirst(),
  ).toEqual({ reconcile_mode: "off" });
});
