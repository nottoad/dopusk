import { afterEach, beforeEach, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { GITLAB_CONNECTOR_SCHEMA } from "@dopusk/connector-gitlab/schema";
import type { ExternalMember, ExternalObject } from "@dopusk/connector-kit";
import { syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  applyGroupImport,
  applyMemberImport,
  applySystemSnapshot,
  previewGroupImport,
  previewMemberImport,
  runSystemReconcile,
} from "../../src/index";

const actor = {
  kind: "user",
  userId: "admin",
  personId: 1,
  login: "admin",
  role: "admin",
  locale: "en",
} as const;
const clock = new ManualClock("2026-10-01T10:00:00.000Z");
let tdb: TestDatabase;

beforeEach(async () => {
  tdb = await createTestDatabase();
}, 120_000);
afterEach(async () => {
  await tdb?.stop();
}, 60_000);

function makeConfig() {
  return loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
      DOPUSK_DATABASE_URL: tdb.appUrl,
      DOPUSK_AUTH_SECRET: "test-session-secret-value-32-bytes",
      DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-secret-value",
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
      clientId: web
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
      scope:
        groups: [team, empty]
        projects: [team/app]
        usernamePrefix: pilot-
`,
    },
  );
}

async function setup() {
  const db = tdb.appDb;
  const config = makeConfig();
  await syncTargetSystems(db, config.systems);
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "gitlab")
    .executeTakeFirstOrThrow();
  const accounts = [
    { id: "1", login: "pilot-alice", level: "developer" },
    { id: "2", login: "pilot-bob", level: "developer" },
    { id: "3", login: "pilot-carol", level: "maintainer" },
    { id: "4", login: "outside", level: "maintainer" },
    { id: "5", login: "outsider", level: "maintainer" },
  ];
  const objects: ExternalObject[] = [
    ...["group:team", "project:team/app", "group:team/child", "group:empty", "group:"].map(
      (path) => ({
        kind: "group" as const,
        externalId: path,
        name: path,
        attrs: {},
      }),
    ),
    ...accounts.map((account) => ({
      kind: "account" as const,
      externalId: account.id,
      name: account.login,
      attrs: { login: account.login, email: `${account.login}@example.com`, enabled: true },
    })),
  ];
  const members: ExternalMember[] = accounts.map((account) => ({
    account: { externalId: account.id, login: account.login },
    attrs: { level: account.level },
  }));
  await applySystemSnapshot(db, {
    systemId: system.id,
    systemCode: "gitlab",
    identitySystemCode: "keycloak",
    objects,
    membersByGroup: new Map([
      ["group:team", members],
      ["project:team/app", members],
    ]),
    clock,
  });
  const options = {
    config,
    clock,
    schemas: {
      gitlab: GITLAB_CONNECTOR_SCHEMA,
    },
  };
  return { db, config, system, objects, members, options };
}

it("imports scoped GitLab objects and matching members only, and is idempotent", async () => {
  const { db, system, objects, members, options } = await setup();
  const preview = await previewGroupImport(db, actor, "gitlab", options);
  expect(preview.groups.map((group) => group.path)).toEqual([
    "group:empty",
    "group:team",
    "project:team/app",
  ]);
  expect(preview.groups.find((group) => group.path === "group:team")).toMatchObject({
    parentPath: null,
    recommended: true,
    covered: 0,
    elevated: 0,
    onlyHere: 3,
    suggestedAccessLevel: "developer",
    suggestedMaxLevel: "maintainer",
  });
  expect(preview.groups.find((group) => group.path === "project:team/app")).toMatchObject({
    parentPath: "group:team",
    recommended: false,
    covered: 3,
    elevated: 0,
    onlyHere: 0,
    suggestedAccessLevel: null,
    suggestedMaxLevel: null,
  });
  const result = await applyGroupImport(
    db,
    actor,
    {
      system: "gitlab",
      paths: ["group:team", "project:team/app"],
      accessLevels: { "group:team": "developer", "project:team/app": "maintainer" },
    },
    options,
  );
  expect(result.created).toBe(2);
  const rows = await db
    .selectFrom("entitlement")
    .select(["id", "external_ref"])
    .where("system_id", "=", system.id)
    .orderBy("id")
    .execute();
  expect(rows.map((row) => row.external_ref)).toEqual([
    { object: "group:team", level: "developer" },
    { object: "project:team/app", level: "maintainer" },
  ]);
  expect(
    (
      await applyGroupImport(
        db,
        actor,
        { system: "gitlab", paths: ["group:team", "project:team/app"] },
        options,
      )
    ).skipped,
  ).toBe(2);
  const ids = rows.map((row) => Number(row.id));
  const reversedIds = [...ids].reverse();
  const membersPreview = await previewMemberImport(db, actor, reversedIds, options);
  expect(membersPreview.grants).toMatchObject([
    { entitlementId: ids[0], count: 2 },
    { entitlementId: ids[1], count: 1, covered: 2 },
  ]);
  expect(membersPreview.orphans).toMatchObject([
    { entitlementId: ids[0], externalId: "3", reason: "level_not_allowed" },
  ]);
  const imported = await applyMemberImport(db, actor, reversedIds, options);
  expect(imported.created).toBe(3);
  expect(imported.byEntitlement).toMatchObject([
    { entitlementId: ids[0], created: 2 },
    { entitlementId: ids[1], created: 1, covered: 2 },
  ]);
  expect(imported.orphans).toEqual(membersPreview.orphans);
  await db
    .updateTable("external_object")
    .set({ attrs: JSON.stringify({ enabled: true, login: "pilot-alice" }) })
    .where("system_id", "=", system.id)
    .where("kind", "=", "account")
    .where("external_id", "=", "1")
    .execute();
  const projectIds = reversedIds.slice(0, 1);
  expect(await previewMemberImport(db, actor, projectIds, options)).toMatchObject({
    grants: [{ entitlementId: ids[1], count: 0, covered: 2 }],
    orphans: [],
  });
  expect(await applyMemberImport(db, actor, projectIds, options)).toMatchObject({
    byEntitlement: [{ entitlementId: ids[1], created: 0, covered: 2 }],
    orphans: [],
  });
  expect((await applyMemberImport(db, actor, ids, options)).created).toBe(0);

  await applySystemSnapshot(db, {
    systemId: system.id,
    systemCode: "gitlab",
    identitySystemCode: "keycloak",
    objects,
    membersByGroup: new Map([
      ["group:team", members.filter((member) => ["1", "2"].includes(member.account.externalId))],
      ["project:team/app", members.filter((member) => member.account.externalId === "3")],
    ]),
    clock,
  });
  expect(
    (
      await db
        .selectFrom("entitlement")
        .select("reconcile_mode")
        .where("system_id", "=", system.id)
        .execute()
    ).map((row) => row.reconcile_mode),
  ).toEqual(["observe", "observe"]);
  expect(await runSystemReconcile(db, system.id, { clock, ceiling: "observe" })).toMatchObject({
    status: "done",
    entitlementsChecked: 2,
    extraFound: 0,
    missingFound: 0,
  });
});

it("rejects an absent GitLab scope with and without a snapshot", async () => {
  const { db, config, system, options } = await setup();
  const unscoped = {
    ...options,
    config: {
      ...config,
      systems: config.systems.map((entry) =>
        entry.code === "gitlab"
          ? { ...entry, connection: { baseUrl: "https://git.example.com" } }
          : entry,
      ),
    },
  };
  await expect(previewGroupImport(db, actor, "gitlab", unscoped)).rejects.toMatchObject({
    code: "validation",
  });
  await expect(
    applyGroupImport(db, actor, { system: "gitlab", paths: ["group:team"] }, unscoped),
  ).rejects.toMatchObject({ code: "validation" });
  await db.deleteFrom("external_object").where("system_id", "=", system.id).execute();
  await expect(previewGroupImport(db, actor, "gitlab", unscoped)).rejects.toMatchObject({
    code: "validation",
  });
});

it("rejects a snapshot object outside the explicit scope", async () => {
  const { db, system, options } = await setup();
  const result = await applyGroupImport(
    db,
    actor,
    {
      system: "gitlab",
      paths: ["group:team/child"],
      accessLevels: { "group:team/child": "developer" },
    },
    options,
  );
  expect(result).toMatchObject({ created: 0, disappeared: ["group:team/child"] });
  expect(
    await db.selectFrom("entitlement").select("id").where("system_id", "=", system.id).execute(),
  ).toHaveLength(0);
});

it("skips an object without a supported member level unless a level is selected", async () => {
  const { db, system, options } = await setup();
  const preview = await previewGroupImport(db, actor, "gitlab", options);
  expect(preview.groups.find((group) => group.path === "group:empty")).toMatchObject({
    suggestedAccessLevel: null,
  });
  expect(
    await applyGroupImport(db, actor, { system: "gitlab", paths: ["group:empty"] }, options),
  ).toMatchObject({ created: 0, skipped: 1 });
  expect(
    await db.selectFrom("entitlement").select("id").where("system_id", "=", system.id).execute(),
  ).toHaveLength(0);
  expect(
    await applyGroupImport(
      db,
      actor,
      { system: "gitlab", paths: ["group:empty"], accessLevels: { "group:empty": "reporter" } },
      options,
    ),
  ).toMatchObject({ created: 1, skipped: 0 });
});

it("normalizes whitespace in scoped paths", async () => {
  const { db, config, options } = await setup();
  const spaced = {
    ...options,
    config: {
      ...config,
      systems: config.systems.map((entry) =>
        entry.code === "gitlab"
          ? {
              ...entry,
              connection: {
                ...entry.connection,
                scope: { groups: [" team ", "  "], projects: [" project:team/app "] },
              },
            }
          : entry,
      ),
    },
  };
  const preview = await previewGroupImport(db, actor, "gitlab", spaced);
  expect(preview.groups.map((group) => group.path)).toEqual(["group:team", "project:team/app"]);
  expect(
    await applyGroupImport(
      db,
      actor,
      {
        system: "gitlab",
        paths: ["group:team", "project:team/app"],
        accessLevels: { "project:team/app": "developer" },
      },
      spaced,
    ),
  ).toMatchObject({ created: 2, disappeared: [] });
});

it("reports owner_only suggestionReason when uncovered GitLab members are all owners", async () => {
  const { db, system, objects, options } = await setup();
  await applySystemSnapshot(db, {
    systemId: system.id,
    systemCode: "gitlab",
    identitySystemCode: "keycloak",
    objects,
    membersByGroup: new Map([
      [
        "group:team",
        [
          { account: { externalId: "1", login: "pilot-alice" }, attrs: { level: "developer" } },
          { account: { externalId: "2", login: "pilot-bob" }, attrs: { level: "developer" } },
          { account: { externalId: "3", login: "pilot-carol" }, attrs: { level: "owner" } },
        ],
      ],
      [
        "project:team/app",
        [
          { account: { externalId: "1", login: "pilot-alice" }, attrs: { level: "owner" } },
          { account: { externalId: "2", login: "pilot-bob" }, attrs: { level: "developer" } },
        ],
      ],
    ]),
    clock,
  });

  const firstPreview = await previewGroupImport(db, actor, "gitlab", options);
  const teamGroup = firstPreview.groups.find((group) => group.path === "group:team");
  const appProject = firstPreview.groups.find((group) => group.path === "project:team/app");
  const emptyGroup = firstPreview.groups.find((group) => group.path === "group:empty");

  expect(teamGroup).toMatchObject({
    recommended: true,
    covered: 0,
    elevated: 0,
    onlyHere: 3,
    suggestedAccessLevel: "developer",
    suggestedMaxLevel: "developer",
  });
  expect(teamGroup && "suggestionReason" in teamGroup).toBe(false);

  expect(appProject).toMatchObject({
    parentPath: "group:team",
    recommended: true,
    covered: 1,
    elevated: 1,
    onlyHere: 0,
    suggestedAccessLevel: null,
    suggestedMaxLevel: null,
    suggestionReason: "owner_only",
  });

  expect(emptyGroup).toMatchObject({
    recommended: true,
    covered: 0,
    elevated: 0,
    onlyHere: 0,
    suggestedAccessLevel: null,
    suggestedMaxLevel: null,
  });
  expect(emptyGroup && "suggestionReason" in emptyGroup).toBe(false);

  await applySystemSnapshot(db, {
    systemId: system.id,
    systemCode: "gitlab",
    identitySystemCode: "keycloak",
    objects,
    membersByGroup: new Map([
      [
        "group:team",
        [{ account: { externalId: "3", login: "pilot-carol" }, attrs: { level: "owner" } }],
      ],
    ]),
    clock,
  });

  const secondPreview = await previewGroupImport(db, actor, "gitlab", options);
  expect(secondPreview.groups.find((group) => group.path === "group:team")).toMatchObject({
    recommended: true,
    covered: 0,
    elevated: 0,
    onlyHere: 1,
    suggestedAccessLevel: null,
    suggestedMaxLevel: null,
    suggestionReason: "owner_only",
  });

  await applyGroupImport(
    db,
    actor,
    { system: "gitlab", paths: ["group:team"], accessLevels: { "group:team": "owner" } },
    options,
  );
  const thirdPreview = await previewGroupImport(db, actor, "gitlab", options);
  const existingTeam = thirdPreview.groups.find((group) => group.path === "group:team");
  expect(existingTeam).toMatchObject({
    state: "exists",
    recommended: false,
    covered: 0,
    elevated: 0,
    onlyHere: 1,
    suggestedAccessLevel: null,
    suggestedMaxLevel: null,
  });
  expect(existingTeam && "suggestionReason" in existingTeam).toBe(false);
});
