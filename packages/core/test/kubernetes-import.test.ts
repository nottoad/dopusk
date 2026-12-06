import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  createApiBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  type Actor,
  applyGroupImport,
  applyMemberImport,
  applySystemSnapshot,
  createOutbox,
  getConnectorSchema,
} from "../src/index";

const clock = new ManualClock("2026-12-03T08:00:00Z");
const systemCode = "cluster";
const object = "ns:team-a";
const subject = "oidc:example-user";
let testDatabase: TestDatabase;

beforeAll(async () => {
  testDatabase = await createTestDatabase();
  await migratePgBoss(testDatabase.url);
  await grantAppRolePrivileges(testDatabase.ownerDb);
});

afterAll(async () => {
  await testDatabase?.stop();
});

test("imports a cluster draft and enqueues one sync task for an imported Kubernetes grant", async () => {
  const { appDb: db, appUrl, ownerDb } = testDatabase;
  const config = loadConfig(
    { DOPUSK_ENV: "test", DOPUSK_DATABASE_URL: appUrl },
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
    name: Kubernetes fixture
    type: kubernetes
    connection:
      server: https://cluster.example.com
      subject:
        prefix: "oidc:"
      levels: [inspect, operate]
      scope:
        namespaces: [team-a]
        cluster: true
    secrets:
      tokenEnv: DOPUSK_KUBERNETES_FIXTURE_TOKEN
`,
    },
  );
  await syncTargetSystems(db, config.systems);
  const { id: systemId } = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", systemCode)
    .executeTakeFirstOrThrow();
  const { id: adminId } = await db
    .insertInto("person")
    .values({ login: "import-admin", full_name: "Import Admin", status: "active" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const actor: Actor = {
    kind: "user",
    userId: "import-admin",
    personId: Number(adminId),
    login: "import-admin",
    role: "admin",
    locale: "en",
  };
  const email = "example-user@example.com";
  const { id: personId } = await db
    .insertInto("person")
    .values({ login: "example-user", email, full_name: "Example User", status: "active" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await applySystemSnapshot(db, {
    systemId,
    systemCode,
    identitySystemCode: config.auth.identitySystem,
    objects: [
      { kind: "group", externalId: object, name: "team-a", attrs: {} },
      { kind: "group", externalId: "cluster", name: "Cluster", attrs: {} },
      { kind: "account", externalId: subject, name: subject, attrs: { login: subject, email } },
    ],
    membersByGroup: new Map([
      [object, [{ account: { externalId: subject, login: subject }, attrs: { level: "inspect" } }]],
    ]),
    clock,
  });
  const system = config.systems.find((entry) => entry.code === systemCode);
  const schema = getConnectorSchema("kubernetes", system?.connection);
  if (!schema) throw new Error("Missing Kubernetes connector schema");
  expect(
    await applyGroupImport(
      db,
      actor,
      { system: systemCode, paths: ["cluster"], accessLevels: { cluster: "view" } },
      { config, clock, schemas: { [systemCode]: schema } },
    ),
  ).toMatchObject({ created: 1 });
  expect(
    await db
      .selectFrom("entitlement")
      .select(["name", "external_ref", "is_requestable"])
      .where("system_id", "=", systemId)
      .where("code", "=", "cluster")
      .executeTakeFirstOrThrow(),
  ).toEqual({
    name: "cluster",
    external_ref: { object: "cluster", level: "view" },
    is_requestable: false,
  });
  await db
    .updateTable("external_account")
    .set({ person_id: personId })
    .where("system_id", "=", systemId)
    .where("external_id", "=", subject)
    .executeTakeFirstOrThrow();

  const { id: entitlementId } = await db
    .insertInto("entitlement")
    .values({
      system_id: systemId,
      code: "team-a",
      name: "team-a",
      external_ref: JSON.stringify({ object, level: "operate", maxLevel: "operate" }),
      reconcile_mode: "off",
      term_policy: "fixed",
      default_term_days: 4,
      max_term_days: 7,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const boss = createApiBoss(appUrl);
  try {
    await boss.start();
    const options = { config, clock, outbox: createOutbox({ boss }) };
    const ids = [Number(entitlementId)];
    expect(await applyMemberImport(db, actor, ids, options)).toMatchObject({ created: 1 });
    expect(await applyMemberImport(db, actor, ids, options)).toMatchObject({ created: 0 });

    const grant = await db
      .selectFrom("access_grant")
      .select(["id", "status", "origin", "level", "expires_at"])
      .where("person_id", "=", personId)
      .where("entitlement_id", "=", entitlementId)
      .executeTakeFirstOrThrow();
    expect(grant).toMatchObject({ status: "active", origin: "import", level: "inspect" });
    const tasks = await db
      .selectFrom("outbox_task")
      .select(["id", "operation", "status", "requested_by", "idempotency_key"])
      .where("grant_id", "=", grant.id)
      .execute();
    expect(tasks).toEqual([
      {
        id: expect.any(String),
        operation: "sync_grant",
        status: "queued",
        requested_by: adminId,
        idempotency_key: `sync_grant:${grant.id}:active:${grant.expires_at?.toISOString()}`,
      },
    ]);

    const jobs = await sql<{ task_id: string }>`
      SELECT data->>'taskId' AS task_id FROM pgboss.job WHERE name = 'sync_grant'
    `.execute(ownerDb);
    expect(jobs.rows).toEqual(tasks.map(({ id }) => ({ task_id: id })));
  } finally {
    await boss.stop();
  }
});
