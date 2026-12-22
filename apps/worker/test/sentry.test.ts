import { expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createConnector } from "@dopusk/connector-kit";
import { createSentryConnector, SENTRY_CONNECTOR_TYPE } from "@dopusk/connector-sentry";
import { createSentryStub } from "@dopusk/connector-sentry/testing";
import {
  type Actor,
  applyGroupImport,
  applyMemberImport,
  createOutbox,
  decideRequestItemWithExtension,
  enforceDrift,
  expireGrants,
  getConnectorSchema,
  offboardPerson,
  previewGroupImport,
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

const SYSTEM = "sentry";
const IDP = "keycloak-idp";
const ROLE = "orgRole";
const BACKEND = "team:backend-core";
const FRONTEND = "team:frontend";

type SentryStub = ReturnType<typeof createSentryStub>;

async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 15_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for the Sentry worker");
}

async function startSentry(stub: SentryStub, connection: Record<string, unknown>) {
  const clock = new ManualClock("2026-12-09T10:00:00.000Z");
  const registry = createDefaultConnectorRegistry(clock);
  const connector = createSentryConnector(
    { connection, secrets: stub.secrets },
    { fetch: stub.fetch, now: () => clock.now().getTime() },
  );
  const schema = getConnectorSchema(SENTRY_CONNECTOR_TYPE, connection);
  if (!schema) throw new Error("The Sentry schema is not registered");

  const testDb = await createTestDatabase();
  const apiBoss = createApiBoss(testDb.appUrl);
  const db = testDb.appDb;
  let worker: WorkerRuntime | undefined;
  const stop = async () => {
    await worker?.stop();
    await apiBoss.stop();
    await testDb.stop();
  };

  try {
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const config: AppConfig = loadConfig(
      {
        DOPUSK_DATABASE_URL: testDb.appUrl,
        DOPUSK_SENTRY_TOKEN: stub.secrets.tokenEnv,
        KC_IDP_SECRET: "idp-secret-value",
      },
      {
        profile: "worker",
        yaml: JSON.stringify({
          env: "test",
          telemetry: { enabled: false },
          app: { baseUrl: "https://panel.example.com" },
          auth: {
            providers: [
              {
                id: "keycloak",
                name: "Keycloak",
                type: "oidc",
                issuer: "https://idp.example.com/realms/main",
                clientId: "dopusk-web",
                clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
              },
            ],
            identitySystem: IDP,
          },
          systems: [
            {
              code: IDP,
              name: "Keycloak IdP",
              type: "keycloak",
              connection: {
                baseUrl: "https://idp.example.com",
                realm: "main",
                clientId: "dopusk-connector",
              },
              secrets: { clientSecretEnv: "KC_IDP_SECRET" },
            },
            {
              code: SYSTEM,
              name: "Sentry",
              type: SENTRY_CONNECTOR_TYPE,
              secrets: { tokenEnv: "DOPUSK_SENTRY_TOKEN" },
              connection,
              reconcileCeiling: "enforce",
            },
          ],
          outbox: { retryLimit: 5, retryDelay: "1s", retryDelayMax: "1s" },
        }),
      },
    );
    await syncTargetSystems(db, config.systems);
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", SYSTEM)
      .executeTakeFirstOrThrow();

    const person = async (login: string, email?: string) =>
      (
        await db
          .insertInto("person")
          .values({
            login,
            full_name: login,
            status: "active",
            ...(email ? { email } : {}),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const administrator = await person("operator");
    await db
      .insertInto("system_owner")
      .values({ system_id: system.id, person_id: administrator })
      .execute();
    const admin: Actor = {
      kind: "user",
      userId: "sentry-operator",
      personId: Number(administrator),
      login: "operator",
      role: "admin",
      locale: "en",
    };

    worker = createWorker({
      db,
      config,
      clock,
      port: 0,
      pollingIntervalSeconds: 0.5,
      schedules: [],
      faviconFetch: async () => new Response(null, { status: 404 }),
      connectorRegistry: { ...registry, [SENTRY_CONNECTOR_TYPE]: () => connector },
    });
    await worker.start();

    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const schemas = { [SYSTEM]: schema };
    const options = { config, clock, schemas, outbox, notify: async () => {} };
    const waitTask = (taskId: number) =>
      waitFor(async () => {
        const row = await db
          .selectFrom("outbox_task")
          .select(["status", "result"])
          .where("id", "=", String(taskId))
          .executeTakeFirstOrThrow();
        return row.status === "done" || row.status === "failed" ? row : undefined;
      });
    const refresh = async () => {
      clock.advanceBy(60_000);
      const task = await requestSystemRefresh(db, apiBoss, admin, SYSTEM);
      expect(await waitTask(task.taskId)).toMatchObject({ status: "done" });
    };
    return {
      clock,
      registry,
      db,
      apiBoss,
      config,
      system,
      person,
      administrator,
      admin,
      outbox,
      schemas,
      options,
      waitTask,
      refresh,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

type Sentry = Awaited<ReturnType<typeof startSentry>>;

it("runs the Sentry organization role and team lifecycle through the worker", async () => {
  const stub = createSentryStub();
  stub.members.splice(
    stub.members.findIndex((entry) => entry.id === "14"),
    1,
  );
  const outside = [
    "olivia@example.com",
    "ollie@example.com",
    "erin@example.com",
    "frank@example.com",
  ];
  const connection = {
    baseUrl: stub.connection.baseUrl,
    organizationSlug: stub.connection.organizationSlug,
    createAccounts: true,
    import: { excludeAccounts: outside },
  };
  const sentry = await startSentry(stub, connection);
  const {
    clock,
    registry,
    db,
    apiBoss,
    config,
    system,
    person,
    admin,
    outbox,
    schemas,
    options,
    waitTask,
    refresh,
  } = sentry;

  try {
    const alice = await person("alice", "alice@example.com");
    const bob = await person("bob", "bob@example.com");
    const dave = await person("dave", "dave@example.com");
    const gina = await person("gina", "gina@example.com");

    expect(Object.hasOwn(registry, SENTRY_CONNECTOR_TYPE)).toBe(true);
    expect(createConnector(registry, SENTRY_CONNECTOR_TYPE, stub).describe().capabilities).toEqual([
      "disableAccount",
    ]);

    const sentryMember = (id: string) => stub.members.find((entry) => entry.id === id);
    const accountOf = async (personId: string) =>
      db
        .selectFrom("external_account")
        .select(["id", "external_id"])
        .where("system_id", "=", system.id)
        .where("person_id", "=", personId)
        .executeTakeFirstOrThrow();
    const openDrift = async () =>
      db
        .selectFrom("drift_event")
        .leftJoin("external_account", "external_account.id", "drift_event.external_account_id")
        .leftJoin("entitlement", "entitlement.id", "drift_event.entitlement_id")
        .select((eb) => [
          "drift_event.id",
          "drift_event.kind",
          "drift_event.details",
          eb.ref("entitlement.code").as("code"),
          "external_account.external_id",
        ])
        .where("drift_event.resolved_at", "is", null)
        .orderBy("drift_event.id")
        .execute();
    // The connector changes the stub before the worker commits: a wait ends on the database too.
    const settled = async (changed: () => boolean): Promise<void> => {
      await waitFor(async () => (changed() && (await openDrift()).length === 0 ? true : undefined));
    };
    const item = async (code: string) =>
      db
        .selectFrom("entitlement")
        .select(["id", "revision"])
        .where("system_id", "=", system.id)
        .where("code", "=", code)
        .executeTakeFirstOrThrow();

    const check = await requestSystemCheck(db, apiBoss, admin, SYSTEM);
    expect(await waitTask(check.taskId)).toMatchObject({
      status: "done",
      result: { ok: true },
    });

    // A team membership carries the base organization role: Bob keeps it through his team.
    await refresh();
    expect(
      (
        await db
          .selectFrom("external_object")
          .select("external_id")
          .where("system_id", "=", system.id)
          .where("kind", "=", "membership")
          .where("parent_external_id", "=", ROLE)
          .orderBy("external_id")
          .execute()
      ).map(({ external_id }) => external_id),
    ).toEqual(["10", "11", "12", "15"]);
    expect((await accountOf(alice)).external_id).toBe("12");
    expect((await accountOf(bob)).external_id).toBe("13");
    expect((await accountOf(dave)).external_id).toBe("15");

    expect(await previewGroupImport(db, admin, SYSTEM, options)).toMatchObject({
      groups: [
        { path: ROLE, state: "new" },
        { path: BACKEND, state: "new" },
        { path: FRONTEND, state: "new" },
      ],
    });
    expect(
      await applyGroupImport(
        db,
        admin,
        { system: SYSTEM, paths: [ROLE, BACKEND, FRONTEND] },
        options,
      ),
    ).toEqual({ created: 3, skipped: 0, disappeared: [] });
    const role = await item("orgrole");
    const backend = await item("team-backend-core");
    const frontend = await item("team-frontend");
    await updateEntitlement(
      db,
      admin,
      Number(role.id),
      {
        revision: role.revision,
        externalRef: { object: ROLE, level: "member", maxLevel: "owner" },
      },
      options,
    );
    expect(
      await applyMemberImport(db, admin, [Number(role.id), Number(backend.id)], options),
    ).toMatchObject({ created: 4, orphans: [] });
    const grantsOf = async (personId: string, entitlementId: string) =>
      db
        .selectFrom("access_grant")
        .select(["id", "status", "level", "expires_at"])
        .where("person_id", "=", personId)
        .where("entitlement_id", "=", entitlementId)
        .executeTakeFirstOrThrow();
    expect(await grantsOf(alice, role.id)).toMatchObject({ status: "active", level: "admin" });
    expect(await grantsOf(dave, role.id)).toMatchObject({ status: "active", level: "member" });
    expect(await grantsOf(bob, backend.id)).toMatchObject({ status: "active" });

    await refresh();
    expect(await openDrift()).toEqual([]);

    const detailsOf = (row: { details: unknown }) =>
      typeof row.details === "string" ? JSON.parse(row.details) : row.details;

    // `observe` reports a role nobody granted and a lost membership.
    const bobMember = sentryMember("13");
    const aliceMember = sentryMember("12");
    const daveMember = sentryMember("15");
    if (!bobMember || !aliceMember || !daveMember) throw new Error("The stub lost its members");
    bobMember.orgRole = "admin";
    aliceMember.teams.splice(aliceMember.teams.indexOf("backend-core"), 1);
    daveMember.teams.push("frontend");
    await refresh();
    const drift = await openDrift();
    expect(drift.map(({ kind, code, external_id }) => [kind, code, external_id])).toEqual([
      ["extra", "orgrole", "13"],
      ["missing", "team-backend-core", null],
    ]);

    // Manual enforcement in `observe` releases the ungranted role and keeps the team.
    const promoted = drift.find(
      ({ kind, external_id }) => kind === "extra" && external_id === "13",
    );
    if (!promoted) throw new Error("The promoted member has no drift");
    expect(detailsOf(promoted)).toEqual({ actualLevel: "admin" });
    await enforceDrift(db, admin, Number(promoted.id), options);
    await waitFor(async () => {
      const drift = await db
        .selectFrom("drift_event")
        .select("resolved_at")
        .where("id", "=", promoted.id)
        .executeTakeFirstOrThrow();
      return bobMember.orgRole === "member" && drift.resolved_at !== null ? drift : undefined;
    });
    expect(bobMember.teams).toEqual(["backend-core"]);
    expect(sentryMember("15")?.teams).toEqual(["frontend"]);

    // `enforce` restores the lost membership and the granted role.
    for (const [itemRow, code] of [
      [backend, "team-backend-core"],
      [role, "orgrole"],
    ] as const) {
      await updateEntitlement(
        db,
        admin,
        Number(itemRow.id),
        { revision: (await item(code)).revision, reconcileMode: "enforce" },
        options,
      );
    }
    await refresh();
    await settled(() => aliceMember.teams.includes("backend-core"));
    expect(aliceMember.teams).toEqual(["backend-core"]);

    aliceMember.orgRole = "member";
    await refresh();
    await settled(() => aliceMember.orgRole === "admin");
    expect(await openDrift()).toEqual([]);

    // The expiry of the role keeps the base role that the team still needs.
    const aliceRole = await grantsOf(alice, role.id);
    await db
      .updateTable("access_grant")
      .set({ expires_at: new Date(clock.now().getTime() - 1_000) })
      .where("id", "=", aliceRole.id)
      .execute();
    await expireGrants(db, { ...options, reconcileConfig: config });
    await waitFor(async () => {
      const grant = await db
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", aliceRole.id)
        .executeTakeFirstOrThrow();
      return grant.status === "revoked" && aliceMember.orgRole === "member" ? grant : undefined;
    });
    expect(aliceMember.teams).toEqual(["backend-core"]);

    // With the last team gone, nothing keeps the member in the organization.
    const aliceTeam = await grantsOf(alice, backend.id);
    await db
      .updateTable("access_grant")
      .set({ expires_at: new Date(clock.now().getTime() - 1_000) })
      .where("id", "=", aliceTeam.id)
      .execute();
    await expireGrants(db, { ...options, reconcileConfig: config });
    await waitFor(async () => {
      const grant = await db
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", aliceTeam.id)
        .executeTakeFirstOrThrow();
      return grant.status === "revoked" && !aliceMember.teams.length ? grant : undefined;
    });
    expect(aliceMember.orgRole).toBe("member");

    await refresh();
    await settled(() => !sentryMember("12"));
    expect(await openDrift()).toEqual([]);

    // A request for someone outside the organization invites them with the team.
    await updateEntitlement(
      db,
      admin,
      Number(frontend.id),
      {
        revision: (await item("team-frontend")).revision,
        reconcileMode: "observe",
        isRequestable: true,
      },
      options,
    );
    const request = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: gina,
        beneficiary_id: gina,
        justification: "Frontend work",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const requestItem = await db
      .insertInto("request_item")
      .values({
        request_id: request.id,
        entitlement_id: frontend.id,
        kind: "grant",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await decideRequestItemWithExtension(
      db,
      admin,
      Number(requestItem.id),
      { decision: "approved" },
      options,
      async () => {},
    );
    const invited = await waitFor(async () => {
      const [account, grant] = await Promise.all([
        db
          .selectFrom("external_account")
          .select("external_id")
          .where("system_id", "=", system.id)
          .where("person_id", "=", gina)
          .executeTakeFirst(),
        db
          .selectFrom("access_grant")
          .select("status")
          .where("person_id", "=", gina)
          .where("entitlement_id", "=", frontend.id)
          .executeTakeFirst(),
      ]);
      const member = account && sentryMember(account.external_id);
      return grant?.status === "active" && member?.teams.includes("frontend") ? member : undefined;
    });
    expect(invited).toMatchObject({ email: "gina@example.com", orgRole: "member", pending: true });
    expect(await accountOf(gina)).toMatchObject({ external_id: invited.id });
    // The team item now observes Dave's membership that no grant covers.
    await refresh();
    expect(await openDrift()).toEqual([
      expect.objectContaining({ kind: "extra", code: "team-frontend", external_id: "15" }),
    ]);

    // Offboarding removes the member together with the team memberships.
    const offboarding = await offboardPerson(
      db,
      admin,
      Number(bob),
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
    expect(sentryMember("13")).toBeUndefined();
    expect(await grantsOf(bob, backend.id)).toMatchObject({ status: "revoked" });
  } finally {
    await sentry.stop();
  }
}, 120_000);

// Sentry gives a member who was removed and added again a new ID; the address stays.
function addAgain(stub: SentryStub): void {
  const index = stub.members.findIndex((entry) => entry.id === "12");
  stub.members.splice(index, 1, {
    id: "41",
    email: "alice@example.com",
    name: "Alice",
    orgRole: "member",
    teams: [],
  });
}

async function linkAlice({ db, system, person }: Sentry) {
  const personId = await person("alice", "alice@example.com");
  const { id: accountId } = await db
    .insertInto("external_account")
    .values({
      system_id: system.id,
      external_id: "12",
      login: "alice@example.com",
      person_id: personId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { personId, accountId };
}

async function regrantAndRevoke(snapshotted: boolean): Promise<void> {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);
  const { clock, db, system, administrator, admin, outbox, options } = sentry;

  try {
    const { personId, accountId } = await linkAlice(sentry);
    const { id: entitlementId } = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "orgrole",
        name: "Organization role",
        external_ref: JSON.stringify({ object: ROLE, level: "member", maxLevel: "owner" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id: grantId } = await db
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "import",
        status: "active",
        level: "admin",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("access_grant_source")
      .values({ grant_id: grantId, level: "admin", created_at: clock.now() })
      .execute();

    addAgain(stub);
    if (snapshotted) await sentry.refresh();

    const regrant = await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId,
        grantStatus: "active",
        requestedBy: administrator,
      }),
    );
    expect(await sentry.waitTask(Number(regrant.id))).toMatchObject({ status: "done" });
    expect(stub.members.find((entry) => entry.id === "41")?.orgRole).toBe("admin");
    const linked = await db
      .selectFrom("external_account")
      .select(["id", "external_id"])
      .where("system_id", "=", system.id)
      .where("person_id", "=", personId)
      .execute();
    expect(linked).toEqual([{ id: expect.any(String), external_id: "41" }]);
    // A row the snapshot stored takes over the link; otherwise the linked row takes the new ID.
    expect(linked[0]?.id === accountId).toBe(!snapshotted);
    const events = await db
      .selectFrom("audit_event")
      .select("action")
      .where("action", "like", "external_account.%")
      .orderBy("id")
      .execute();
    expect(events.map(({ action }) => action)).toEqual(
      snapshotted
        ? ["external_account.unlinked", "external_account.linked"]
        : ["external_account.linked"],
    );

    await revokeGrant(db, admin, Number(grantId), { comment: "No longer needed" }, options);
    await waitFor(async () => {
      const grant = await db
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grantId)
        .executeTakeFirstOrThrow();
      return grant.status === "revoked" ? grant : undefined;
    });
    expect(stub.members.some((entry) => entry.id === "41")).toBe(false);
  } finally {
    await sentry.stop();
  }
}

it("rebinds a member added again under a new ID and revokes their role", async () => {
  await regrantAndRevoke(false);
}, 120_000);

it("moves the link to the row a snapshot stored for the new ID and revokes the role", async () => {
  await regrantAndRevoke(true);
}, 120_000);

it("offboards a member added again while the account still holds the old ID", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);
  const { clock, db, admin, outbox, schemas } = sentry;

  try {
    const { personId } = await linkAlice(sentry);
    addAgain(stub);
    const offboarding = await offboardPerson(
      db,
      admin,
      Number(personId),
      { justification: "Alice left the team" },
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
    expect(stub.members.some((entry) => entry.id === "41")).toBe(false);
  } finally {
    await sentry.stop();
  }
}, 120_000);
