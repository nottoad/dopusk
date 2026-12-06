import { expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  createGoogleWorkspaceConnector,
  GOOGLE_WORKSPACE_CONNECTOR_TYPE,
} from "@dopusk/connector-google-workspace";
import { createGoogleWorkspaceStub } from "@dopusk/connector-google-workspace/testing";
import {
  type Actor,
  applyGroupImport,
  applyMemberImport,
  createOutbox,
  decideRequestItemWithExtension,
  getConnectorSchema,
  offboardPerson,
  previewGroupImport,
  previewMemberImport,
  requestSystemCheck,
  requestSystemRefresh,
  revokeGrant,
  updateEntitlement,
} from "@dopusk/core";
import {
  createApiBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock } from "@dopusk/testing";
import { createDefaultConnectorRegistry, createWorker, type WorkerRuntime } from "../src";

const SYSTEM = "workspace";
const ENGINEERING = "group:engineering@example.com";
const NESTED = "group:nested@example.com";
const FORBIDDEN = "group:restricted@example.com";

async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for Google Workspace worker");
}

it("runs the Google Workspace group lifecycle through the worker and catalog import", async () => {
  const clock = new ManualClock("2026-12-01T10:00:00.000Z");
  const registry = createDefaultConnectorRegistry(clock);
  expect(Object.hasOwn(registry, GOOGLE_WORKSPACE_CONNECTOR_TYPE)).toBe(true);
  const schema = getConnectorSchema(GOOGLE_WORKSPACE_CONNECTOR_TYPE);
  expect(schema?.supportsGroupImport).toBe(true);
  if (!schema) throw new Error("Google Workspace schema is missing");
  const schemas = { [SYSTEM]: schema };

  const stub = createGoogleWorkspaceStub({
    now: () => clock.now().getTime(),
    groups: [
      { id: "engineering", email: "engineering@example.com", name: "Engineering" },
      { id: "nested", email: "nested@example.com", name: "Nested" },
      { id: "restricted", email: "restricted@example.com", name: "Restricted" },
    ],
    groupMembers: {
      engineering: [
        { id: "102", email: "bob@example.com", type: "USER", role: "MEMBER" },
        { id: "900", email: "guest@example.net", type: "USER", role: "MEMBER" },
      ],
      nested: [
        { id: "engineering", email: "engineering@example.com", type: "GROUP", role: "MEMBER" },
        { id: "901", email: "visitor@example.net", type: "USER", role: "MEMBER" },
      ],
    },
  });
  const testDb = await createTestDatabase();
  const apiBoss = createApiBoss(testDb.appUrl);
  const db = testDb.appDb;
  let worker: WorkerRuntime | undefined;

  try {
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const connection = { domain: "example.com", forbiddenGroups: ["restricted@example.com"] };
    const config = loadConfig(
      { DOPUSK_DATABASE_URL: testDb.appUrl, DOPUSK_GOOGLE_SA: stub.serviceAccountKey },
      {
        profile: "worker",
        yaml: JSON.stringify({
          env: "test",
          app: { baseUrl: "https://panel.example.com" },
          auth: {
            providers: [
              {
                id: "google",
                name: "Google",
                type: "oidc",
                issuer: "https://accounts.google.com",
                clientId: "dopusk",
                clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
                hostedDomain: "example.com",
              },
            ],
            identitySystem: SYSTEM,
          },
          systems: [
            {
              code: SYSTEM,
              name: "Workspace",
              type: GOOGLE_WORKSPACE_CONNECTOR_TYPE,
              secrets: { serviceAccountKeyEnv: "DOPUSK_GOOGLE_SA" },
              connection,
              reconcileCeiling: "enforce",
            },
          ],
        }),
      },
    );
    await syncTargetSystems(db, config.systems);
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", SYSTEM)
      .executeTakeFirstOrThrow();

    const administrator = await db
      .insertInto("person")
      .values({ login: "operator", full_name: "Operator", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const alice = await db
      .insertInto("person")
      .values({ login: "alice", email: "alice@example.com", full_name: "Alice", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("system_owner")
      .values({ system_id: system.id, person_id: administrator.id })
      .execute();
    const admin: Actor = {
      kind: "user",
      userId: "workspace-operator",
      personId: Number(administrator.id),
      login: "operator",
      role: "admin",
      locale: "en",
    };

    const connector = createGoogleWorkspaceConnector(
      { connection, secrets: { serviceAccountKeyEnv: stub.serviceAccountKey } },
      { fetch: stub.fetch, now: () => clock.now().getTime() },
    );
    worker = createWorker({
      db,
      config,
      clock,
      port: 0,
      pollingIntervalSeconds: 0.5,
      connectorRegistry: { ...registry, [GOOGLE_WORKSPACE_CONNECTOR_TYPE]: () => connector },
    });
    await worker.start();

    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const options = { config, clock, schemas, outbox, notify: async () => {} };
    const waitTask = (taskId: number) =>
      waitFor(async () => {
        const row = await db
          .selectFrom("outbox_task")
          .select(["status", "result", "last_error"])
          .where("id", "=", String(taskId))
          .executeTakeFirstOrThrow();
        return row.status === "done" || row.status === "failed" ? row : undefined;
      });
    const refresh = async () => {
      clock.advanceBy(1000);
      const task = await requestSystemRefresh(db, apiBoss, admin, SYSTEM);
      expect(await waitTask(task.taskId)).toMatchObject({ status: "done" });
    };
    const check = await requestSystemCheck(db, apiBoss, admin, SYSTEM);
    expect(await waitTask(check.taskId)).toMatchObject({
      status: "done",
      result: { ok: true, warnings: ["nested_groups"] },
    });

    await refresh();
    expect(await previewGroupImport(db, admin, SYSTEM, options)).toMatchObject({
      groups: [
        { path: ENGINEERING, state: "new", warnings: ["external_members"] },
        { path: NESTED, state: "new", warnings: ["nested_groups", "external_members"] },
      ],
    });
    await db
      .insertInto("external_object")
      .values({
        system_id: system.id,
        kind: "group",
        external_id: "group:previous@example.com",
        parent_external_id: "",
        name: "Previous snapshot group",
        attrs: JSON.stringify({ aliases: ["restricted@example.com"] }),
        seen_at: clock.now(),
      })
      .execute();
    expect(
      await applyGroupImport(
        db,
        admin,
        {
          system: SYSTEM,
          paths: [ENGINEERING, NESTED, FORBIDDEN, "group:previous@example.com"],
        },
        options,
      ),
    ).toEqual({ created: 2, skipped: 1, disappeared: [FORBIDDEN] });

    const access = await db
      .selectFrom("entitlement")
      .select(["id", "revision"])
      .where("code", "=", "group-engineering-example-com")
      .executeTakeFirstOrThrow();
    const nested = await db
      .selectFrom("entitlement")
      .select(["id", "revision"])
      .where("code", "=", "group-nested-example-com")
      .executeTakeFirstOrThrow();
    const accessId = Number(access.id);
    expect(await previewMemberImport(db, admin, [accessId], options)).toMatchObject({
      grants: [{ count: 1 }],
      orphans: [{ externalId: "900", reason: "external_member" }],
    });
    expect(await applyMemberImport(db, admin, [accessId], options)).toMatchObject({
      created: 1,
      orphans: [{ externalId: "900", reason: "external_member" }],
    });
    const imported = await db
      .selectFrom("entitlement")
      .select("revision")
      .where("id", "=", access.id)
      .executeTakeFirstOrThrow();
    await updateEntitlement(
      db,
      admin,
      accessId,
      {
        revision: imported.revision,
        reconcileMode: "observe",
        isRequestable: true,
      },
      options,
    );
    await expect(
      updateEntitlement(
        db,
        admin,
        Number(nested.id),
        {
          revision: nested.revision,
          reconcileMode: "enforce",
        },
        options,
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "nested_groups" } });
    // Model an entitlement that was already in enforce before nested membership was added.
    await db
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", nested.id)
      .execute();

    const request = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: alice.id,
        beneficiary_id: alice.id,
        justification: "Engineering work",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await db
      .insertInto("request_item")
      .values({
        request_id: request.id,
        entitlement_id: access.id,
        kind: "grant",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await decideRequestItemWithExtension(
      db,
      admin,
      Number(item.id),
      { decision: "approved" },
      options,
      async () => {},
    );
    const grant = await db
      .selectFrom("access_grant")
      .select("id")
      .where("request_item_id", "=", item.id)
      .executeTakeFirstOrThrow();
    const grantStatus = async (status: string) => {
      await waitFor(async () => {
        const row = await db
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow();
        return row.status === status ? row : undefined;
      });
    };
    await grantStatus("active");
    const aliceAccount = { externalId: "101", login: "alice@example.com" };
    const ref = { object: ENGINEERING };
    expect(
      (await connector.listMembers(ENGINEERING)).some(
        ({ account }) => account.externalId === "101",
      ),
    ).toBe(true);
    await connector.revoke(aliceAccount, ref);

    await refresh();
    const drift = await db
      .selectFrom("drift_event")
      .leftJoin("external_account", "external_account.id", "drift_event.external_account_id")
      .select([
        "drift_event.id",
        "drift_event.kind",
        "drift_event.grant_id",
        "external_account.external_id",
      ])
      .where("drift_event.resolved_at", "is", null)
      .where("drift_event.entitlement_id", "in", [access.id, nested.id])
      .orderBy("drift_event.id")
      .execute();
    expect(drift).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "extra", external_id: "900" }),
        expect.objectContaining({ kind: "extra", external_id: "901" }),
        expect.objectContaining({ kind: "missing", grant_id: grant.id }),
      ]),
    );
    expect(
      (
        await db
          .selectFrom("reconcile_run")
          .select("enforced")
          .orderBy("id", "desc")
          .executeTakeFirstOrThrow()
      ).enforced,
    ).toBe(0);
    const nestedExtra = drift.find((row) => row.external_id === "901");
    if (!nestedExtra) throw new Error("The nested group has no external drift");
    const queued = await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "resolve_drift",
        driftEventId: nestedExtra.id,
        requestedBy: null,
      }),
    );
    expect(await waitTask(Number(queued.id))).toMatchObject({
      status: "done",
      result: { status: "skipped", reason: "nested_groups" },
    });
    expect((await connector.listMembers(NESTED)).map(({ account }) => account.externalId)).toEqual([
      "901",
    ]);

    await connector.grant(aliceAccount, ref);
    await revokeGrant(
      db,
      admin,
      Number(grant.id),
      { comment: "Access is no longer needed" },
      options,
    );
    await grantStatus("revoked");
    expect(
      (await connector.listMembers(ENGINEERING)).some(
        ({ account }) => account.externalId === "101",
      ),
    ).toBe(false);

    const bob = await db
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", system.id)
      .where("external_id", "=", "102")
      .executeTakeFirstOrThrow();
    const writesBefore = stub.requests.length;
    const offboarding = await offboardPerson(
      db,
      admin,
      Number(bob.person_id),
      { justification: "Bob left the team" },
      { clock, outbox, connectorSchemas: schemas },
    );
    await waitFor(async () => {
      const row = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(offboarding.id))
        .executeTakeFirstOrThrow();
      return row.status === "completed" ? row : undefined;
    });
    const writes = stub.requests
      .slice(writesBefore)
      .filter(({ method }) => method === "DELETE" || method === "PUT" || method === "PATCH");
    expect(writes.map(({ method, path }) => [method, path])).toEqual([
      ["DELETE", "/admin/directory/v1/groups/engineering/members/102"],
    ]);
    expect(
      (await connector.listMembers(ENGINEERING)).map(({ account }) => account.externalId),
    ).toEqual(["900"]);
  } finally {
    await worker?.stop();
    await apiBoss.stop();
    await testDb.stop();
  }
}, 60_000);
