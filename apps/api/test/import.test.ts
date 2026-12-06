import { expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  importGroupsApplyResponseSchema,
  importGroupsPreviewResponseSchema,
} from "@dopusk/contract";
import { type Actor, applySystemSnapshot } from "@dopusk/core";
import { syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock } from "@dopusk/testing";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

it("previews GitLab access levels and applies an explicit choice per object", async () => {
  const testDb = await createTestDatabase();
  const db = testDb.appDb;
  const clock = new ManualClock("2026-10-01T10:00:00.000Z");
  try {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: testDb.appUrl,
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
      scope:
        groups: [team]
        projects: [team/app]
    reconcileCeiling: observe
`,
      },
    );
    await syncTargetSystems(db, config.systems);
    const person = await db
      .insertInto("person")
      .values({
        login: "import-admin",
        full_name: "Import Admin",
        email: "import-admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const admin: Actor = {
      kind: "user",
      userId: "import-admin",
      personId: Number(person.id),
      login: "import-admin",
      role: "admin",
      locale: "en",
    };
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    const group = "group:team";
    const project = "project:team/app";
    await applySystemSnapshot(db, {
      systemId: system.id,
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      objects: [group, project].map((path) => ({
        kind: "group",
        externalId: path,
        name: path,
        attrs: {},
      })),
      membersByGroup: new Map([
        [group, [{ account: { externalId: "1", login: "alice" }, attrs: { level: "developer" } }]],
      ]),
      clock,
    });

    const app = createTestApp({
      db,
      config,
      clock,
      resolveActor: async () => admin,
      boss: createIdleBoss(),
    });
    try {
      const base = "http://localhost/api/admin/catalog/import";
      const preview = await app.handle(new Request(`${base}/preview?system=gitlab`));
      expect(preview.status).toBe(200);
      const previewBody = await preview.json();
      const apply = (accessLevels: Record<string, string>) =>
        app.handle(
          new Request(`${base}/apply`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ system: "gitlab", paths: [group, project], accessLevels }),
          }),
        );

      const applied = await apply({ [group]: "maintainer", [project]: "reporter" });
      expect(applied.status).toBe(200);
      expect(importGroupsApplyResponseSchema.parse(await applied.json())).toEqual({
        created: 2,
        skipped: 0,
        disappeared: [],
      });
      const drafts = await db
        .selectFrom("entitlement")
        .select("external_ref")
        .where("system_id", "=", system.id)
        .orderBy("code")
        .execute();
      expect(drafts.map((draft) => draft.external_ref)).toEqual([
        { object: group, level: "maintainer" },
        { object: project, level: "reporter" },
      ]);
      expect(importGroupsPreviewResponseSchema.parse(previewBody).groups).toMatchObject([
        { path: group, state: "new", suggestedAccessLevel: "developer" },
        { path: project, state: "new", suggestedAccessLevel: null },
      ]);

      expect((await apply({ [group]: "invalid" })).status).toBe(422);
    } finally {
      await app.stop();
    }
  } finally {
    await testDb.stop();
  }
}, 120_000);
