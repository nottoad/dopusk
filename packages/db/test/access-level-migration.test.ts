import { expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { createTestDatabase } from "@dopusk/testing";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { migrateToLatest } from "../src/index";

it("renames GitLab entitlement and membership levels on upgrade and restores them on rollback", async () => {
  const { ownerDb: db, stop } = await createTestDatabase();
  try {
    const migrator = new Migrator({
      db,
      provider: new TSFileMigrationProvider({
        migrationFolder: fileURLToPath(new URL("../src/migrations", import.meta.url)),
      }),
    });
    const previousMigration = "009_drift_object";
    const baseline = await migrator.migrateTo(previousMigration);
    if (baseline.error) throw baseline.error;

    const gitlab = await db
      .insertInto("target_system")
      .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const keycloak = await db
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();

    const group = { object: "group:team", accessLevel: "developer", metadata: { imported: true } };
    const project = { object: "project:team/app", accessLevel: "reporter" };
    const noLevel = { object: "group:empty" };
    const otherConnector = { object: "/other", accessLevel: "guest" };

    await db
      .insertInto("entitlement")
      .values([
        { system_id: gitlab.id, code: "a-group", name: "Group", external_ref: group },
        { system_id: gitlab.id, code: "b-project", name: "Project", external_ref: project },
        { system_id: gitlab.id, code: "c-empty", name: "Empty", external_ref: noLevel },
        { system_id: keycloak.id, code: "d-other", name: "Other", external_ref: otherConnector },
      ])
      .execute();

    const membership = { accessLevel: "maintainer", expiresAt: "2027-01-15" };
    const membershipWithoutLevel = { expiresAt: "2027-02-01" };
    const account = { accessLevel: "guest" };
    const keycloakMembership = { accessLevel: "reporter" };
    await db
      .insertInto("external_object")
      .values([
        {
          system_id: gitlab.id,
          kind: "membership",
          external_id: "1",
          parent_external_id: group.object,
          attrs: membership,
        },
        {
          system_id: gitlab.id,
          kind: "membership",
          external_id: "2",
          parent_external_id: project.object,
          attrs: membershipWithoutLevel,
        },
        { system_id: gitlab.id, kind: "account", external_id: "3", attrs: account },
        {
          system_id: keycloak.id,
          kind: "membership",
          external_id: "4",
          parent_external_id: otherConnector.object,
          attrs: keycloakMembership,
        },
      ])
      .execute();

    const readRefs = async () =>
      (await db.selectFrom("entitlement").select("external_ref").orderBy("code").execute()).map(
        (row) => row.external_ref,
      );
    const readAttrs = async () =>
      (await db.selectFrom("external_object").select("attrs").orderBy("external_id").execute()).map(
        (row) => row.attrs,
      );

    await migrateToLatest(db);
    expect(await readRefs()).toEqual([
      { object: group.object, level: "developer", metadata: group.metadata },
      { object: project.object, level: "reporter" },
      noLevel,
      otherConnector,
    ]);
    expect(await readAttrs()).toEqual([
      { level: "maintainer", expiresAt: membership.expiresAt },
      membershipWithoutLevel,
      account,
      keycloakMembership,
    ]);

    const rollback = await migrator.migrateTo(previousMigration);
    if (rollback.error) throw rollback.error;
    expect(await readRefs()).toEqual([group, project, noLevel, otherConnector]);
    expect(await readAttrs()).toEqual([
      membership,
      membershipWithoutLevel,
      account,
      keycloakMembership,
    ]);
  } finally {
    await stop();
  }
}, 60_000);
