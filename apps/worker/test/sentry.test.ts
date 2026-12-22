import { expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createConnector } from "@dopusk/connector-kit";
import { createSentryConnector, SENTRY_CONNECTOR_TYPE } from "@dopusk/connector-sentry";
import { createSentryStub } from "@dopusk/connector-sentry/testing";
import {
  type Actor,
  AUDIT_ACTION,
  applyGroupImport,
  applyMemberImport,
  applySystemSnapshot,
  changeManualAccountLink,
  createOutbox,
  createOutboxRegistry,
  decideRequestItemWithExtension,
  enforceDrift,
  expireGrants,
  getConnectorSchema,
  getPersonCard,
  offboardPerson,
  previewGroupImport,
  requestSystemCheck,
  requestSystemRefresh,
  revokeGrant,
  runSystemReconcile,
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
import { registerAccountHandlers } from "../src/handlers/accounts";

const SYSTEM = "sentry";
const IDP = "keycloak-idp";
const ROLE = "orgRole";
const BACKEND = "team:backend-core";
const FRONTEND = "team:frontend";

const ACCOUNT_OPERATION = AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP;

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
    try {
      await worker?.stop();
    } finally {
      try {
        await apiBoss.stop();
      } finally {
        await testDb.stop();
      }
    }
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
      connector,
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

const memberOf = (stub: SentryStub, id: string) => stub.members.find((entry) => entry.id === id);

const writesOf = (stub: SentryStub) =>
  stub.requests.filter((request) => /^(DELETE|POST|PUT) /.test(request));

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

async function seedGrant(
  { clock, db, system }: Sentry,
  personId: string,
  entitlement: {
    code: string;
    name: string;
    external_ref: string;
    reconcile_mode: "observe" | "enforce";
  },
  level: string | null,
): Promise<string> {
  const { id: entitlementId } = await db
    .insertInto("entitlement")
    .values({ system_id: system.id, ...entitlement })
    .returning("id")
    .executeTakeFirstOrThrow();
  const { id: grantId } = await db
    .insertInto("access_grant")
    .values({
      person_id: personId,
      entitlement_id: entitlementId,
      origin: "import",
      status: "active",
      level,
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("access_grant_source")
    .values({ grant_id: grantId, level, created_at: clock.now() })
    .execute();
  return grantId;
}

// An active grant of the organization role `admin`.
function grantRole(
  sentry: Sentry,
  personId: string,
  reconcileMode: "observe" | "enforce" = "observe",
): Promise<string> {
  const entitlement = {
    code: "orgrole",
    name: "Organization role",
    external_ref: JSON.stringify({ object: ROLE, level: "member", maxLevel: "owner" }),
    reconcile_mode: reconcileMode,
  };
  return seedGrant(sentry, personId, entitlement, "admin");
}

function grantTeam(sentry: Sentry, personId: string): Promise<string> {
  const entitlement = {
    code: "team-frontend",
    name: "Frontend",
    external_ref: JSON.stringify({ object: FRONTEND }),
    reconcile_mode: "observe",
  } as const;
  return seedGrant(sentry, personId, entitlement, null);
}

async function syncGrant({ db, outbox, administrator, waitTask }: Sentry, grantId: string) {
  const task = await db.transaction().execute((trx) =>
    outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId,
      grantStatus: "active",
      requestedBy: administrator,
    }),
  );
  return waitTask(Number(task.id));
}

// The result of the newest task of this kind, once it has one.
function newestTask({ db }: Sentry, operation: "sync_grant" | "disable_account") {
  return waitFor(async () => {
    const row = await db
      .selectFrom("outbox_task")
      .select(["status", "result"])
      .where("operation", "=", operation)
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    return row?.status === "done" || row?.status === "failed" ? row : undefined;
  });
}

function accountsOf({ db, system }: Sentry, personId: string) {
  return db
    .selectFrom("external_account")
    .select(["id", "external_id"])
    .where("system_id", "=", system.id)
    .where("person_id", "=", personId)
    .execute();
}

function offboard({ clock, db, admin, outbox, schemas }: Sentry, personId: string) {
  return offboardPerson(
    db,
    admin,
    Number(personId),
    { justification: "Alice left the team" },
    { clock, outbox, connectorSchemas: schemas },
  );
}

async function completeOffboarding(sentry: Sentry, personId: string): Promise<void> {
  const offboarding = await offboard(sentry, personId);
  await waitFor(async () => {
    const row = await sentry.db
      .selectFrom("request")
      .select("status")
      .where("id", "=", String(offboarding.id))
      .executeTakeFirstOrThrow();
    return row.status === "completed" ? row : undefined;
  });
}

async function regrantAndRevoke(snapshotted: boolean): Promise<void> {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);
  const { db, system, admin, options } = sentry;

  try {
    const { personId, accountId } = await linkAlice(sentry);
    const grantId = await grantRole(sentry, personId);

    addAgain(stub);
    if (snapshotted) await sentry.refresh();

    expect(await syncGrant(sentry, grantId)).toMatchObject({ status: "done" });
    expect(memberOf(stub, "41")?.orgRole).toBe("admin");
    const linked = await accountsOf(sentry, personId);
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
    expect(
      await db
        .selectFrom("external_account")
        .select("external_id")
        .where("system_id", "=", system.id)
        .where("external_id", "=", "12")
        .where("person_id", "is not", null)
        .execute(),
    ).toEqual([]);

    await revokeGrant(db, admin, Number(grantId), { comment: "No longer needed" }, options);
    await waitFor(async () => {
      const grant = await db
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grantId)
        .executeTakeFirstOrThrow();
      return grant.status === "revoked" ? grant : undefined;
    });
    expect(memberOf(stub, "41")).toBeUndefined();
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

it("offboards a member added again after the role was granted to them", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);

  try {
    const { personId } = await linkAlice(sentry);
    const grantId = await grantRole(sentry, personId);
    addAgain(stub);
    expect(await syncGrant(sentry, grantId)).toMatchObject({ status: "done" });
    expect(memberOf(stub, "41")?.orgRole).toBe("admin");
    expect(await accountsOf(sentry, personId)).toMatchObject([{ external_id: "41" }]);

    await completeOffboarding(sentry, personId);
    expect(memberOf(stub, "41")).toBeUndefined();
  } finally {
    await sentry.stop();
  }
}, 120_000);

it("offboards a member added again while the account still holds the old ID", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);

  try {
    const { personId } = await linkAlice(sentry);
    addAgain(stub);
    await completeOffboarding(sentry, personId);
    expect(memberOf(stub, "41")).toBeUndefined();
  } finally {
    await sentry.stop();
  }
}, 120_000);

it("leaves a member linked to another person alone", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);
  const { db, system, admin, options } = sentry;

  try {
    const { personId } = await linkAlice(sentry);
    const grantId = await grantRole(sentry, personId);
    addAgain(stub);
    const theirs = memberOf(stub, "41");
    if (!theirs) throw new Error("The stub lost the added member");
    theirs.teams.push("backend-core");
    const other = await sentry.person("alicia");
    await db
      .insertInto("external_account")
      .values({
        system_id: system.id,
        external_id: "41",
        login: "alice@example.com",
        person_id: other,
      })
      .execute();
    const refused = { status: "failed", result: { kind: "permanent", code: "email_mismatch" } };

    // Granting would promote the other person's member.
    expect(await syncGrant(sentry, grantId)).toMatchObject(refused);
    expect(memberOf(stub, "41")).toMatchObject({ orgRole: "member", teams: ["backend-core"] });

    // Revoking would demote them.
    theirs.orgRole = "admin";
    await revokeGrant(db, admin, Number(grantId), { comment: "No longer needed" }, options);
    expect(await newestTask(sentry, "sync_grant")).toMatchObject(refused);

    // Disabling would remove them.
    await offboard(sentry, personId);
    expect(await newestTask(sentry, "disable_account")).toMatchObject(refused);
    await waitFor(async () => {
      const queued = await db
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "in", ["sync_grant", "disable_account"])
        .where("status", "=", "queued")
        .executeTakeFirst();
      return queued ? undefined : true;
    });
    expect(memberOf(stub, "41")).toMatchObject({ orgRole: "admin", teams: ["backend-core"] });
    expect(writesOf(stub)).toEqual([]);
    expect(await accountsOf(sentry, personId)).toMatchObject([{ external_id: "12" }]);
  } finally {
    await sentry.stop();
  }
}, 120_000);

it("closes the extra access a snapshot older than the rebinding reports", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);
  const { clock, connector, db, system, outbox, schemas } = sentry;

  try {
    const { personId } = await linkAlice(sentry);
    const grantId = await grantRole(sentry, personId, "enforce");
    // Read while member 12 still existed, applied only after the link moved on.
    const observedAt = clock.now();
    const objects = (await connector.listObjects()).filter(
      (object) => object.kind === "group" || object.externalId === "12",
    );
    const holders = (await connector.listMembers(ROLE)).filter(
      ({ account }) => account.externalId === "12",
    );
    addAgain(stub);
    expect(await syncGrant(sentry, grantId)).toMatchObject({ status: "done" });
    const writes = writesOf(stub);

    clock.advanceBy(60_000);
    await applySystemSnapshot(db, {
      systemId: system.id,
      systemCode: SYSTEM,
      identitySystemCode: IDP,
      objects,
      membersByGroup: new Map([[ROLE, holders]]),
      observedAt,
      clock,
    });
    await runSystemReconcile(db, system.id, {
      clock,
      ceiling: "enforce",
      identitySystem: IDP,
      schema: schemas[SYSTEM],
      snapshotAt: observedAt,
      outbox,
    });

    const drift = await waitFor(async () => {
      const row = await db
        .selectFrom("drift_event")
        .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
        .select(["drift_event.resolution", "drift_event.last_error"])
        .where("drift_event.kind", "=", "extra")
        .where("external_account.external_id", "=", "12")
        .executeTakeFirst();
      return row && (row.resolution !== null || row.last_error !== null) ? row : undefined;
    });
    expect(drift).toEqual({ resolution: "disappeared", last_error: null });
    expect(memberOf(stub, "41")?.orgRole).toBe("admin");
    expect(writesOf(stub)).toEqual(writes);
  } finally {
    await sentry.stop();
  }
}, 120_000);

// The administrator's link is what stays manual, so no address may match it on its own.
async function keepManualLink(snapshotted: boolean): Promise<void> {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);
  const { clock, config, db, system, admin, person } = sentry;

  try {
    const personId = await person("alice");
    await sentry.refresh();
    const { id: accountId } = await db
      .selectFrom("external_account")
      .select("id")
      .where("system_id", "=", system.id)
      .where("external_id", "=", "12")
      .executeTakeFirstOrThrow();
    await changeManualAccountLink(db, admin, Number(accountId), Number(personId), "link", {
      identitySystem: IDP,
      clock,
    });
    // What vouched for member 12 says nothing about the member added later.
    await db
      .updateTable("external_account")
      .set({
        created_by_dopusk: true,
        synced_email: "alice@example.com",
        person_imported_at: clock.now(),
      })
      .where("id", "=", accountId)
      .execute();
    const grantId = await grantRole(sentry, personId);

    addAgain(stub);
    if (snapshotted) await sentry.refresh();
    expect(await syncGrant(sentry, grantId)).toMatchObject({ status: "done" });

    const card = await getPersonCard(db, admin, Number(personId), {
      clock,
      systems: config.systems,
      identitySystem: IDP,
    });
    expect(card.accounts).toMatchObject([{ externalId: "41", manualLink: true }]);
    if (!snapshotted) {
      expect(
        await db
          .selectFrom("external_account")
          .select(["created_by_dopusk", "synced_email", "person_imported_at"])
          .where("id", "=", accountId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ created_by_dopusk: false, synced_email: null, person_imported_at: null });
    }
  } finally {
    await sentry.stop();
  }
}

it("keeps a manual link manual when the account takes the new ID", async () => {
  await keepManualLink(false);
}, 120_000);

it("keeps a manual link manual when it moves to the row of the new ID", async () => {
  await keepManualLink(true);
}, 120_000);

it("keeps a role protected by the old ID after the member was added again", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, { ...stub.connection, protectedAccounts: ["12"] });

  try {
    const { personId } = await linkAlice(sentry);
    const grantId = await grantRole(sentry, personId);
    addAgain(stub);

    expect(await syncGrant(sentry, grantId)).toMatchObject({
      status: "failed",
      result: { kind: "permanent", code: "protected_account" },
    });
    expect(memberOf(stub, "41")?.orgRole).toBe("member");
    expect(writesOf(stub)).toEqual([]);
    expect(await accountsOf(sentry, personId)).toMatchObject([{ external_id: "12" }]);
  } finally {
    await sentry.stop();
  }
}, 120_000);

it("keeps protecting the old ID after a team grant moved the link to the new one", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, { ...stub.connection, protectedAccounts: ["12"] });
  const { db, admin, options } = sentry;
  const refused = { status: "failed", result: { kind: "permanent", code: "protected_account" } };

  try {
    const { personId } = await linkAlice(sentry);
    const teamGrantId = await grantTeam(sentry, personId);
    const roleGrantId = await grantRole(sentry, personId);
    addAgain(stub);
    expect(await syncGrant(sentry, teamGrantId)).toMatchObject({ status: "done" });
    expect(await accountsOf(sentry, personId)).toMatchObject([{ external_id: "41" }]);
    const writes = writesOf(stub);

    expect(await syncGrant(sentry, roleGrantId)).toMatchObject(refused);
    await revokeGrant(db, admin, Number(roleGrantId), { comment: "No longer needed" }, options);
    expect(await newestTask(sentry, "sync_grant")).toMatchObject(refused);
    expect(writesOf(stub)).toEqual(writes);

    // Offboarding still takes the team away.
    await offboard(sentry, personId);
    expect(await newestTask(sentry, "disable_account")).toMatchObject(refused);
    expect(memberOf(stub, "41")?.orgRole).toBe("member");
    expect(writesOf(stub).filter((request) => !request.includes("/teams/"))).toEqual([]);
  } finally {
    await sentry.stop();
  }
}, 120_000);

it("compensates an account the person left although the grant may not be repaired", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);
  const { clock, db, system, outbox, waitTask } = sentry;

  try {
    const { personId, accountId } = await linkAlice(sentry);
    await db
      .updateTable("external_account")
      .set({ external_id: "13", login: "bob@example.com" })
      .where("id", "=", accountId)
      .execute();
    const grantId = await grantRole(sentry, personId, "observe");
    const { entitlement_id: entitlementId } = await db
      .selectFrom("access_grant")
      .select("entitlement_id")
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    const { id: runId } = await db
      .insertInto("reconcile_run")
      .values({
        system_id: system.id,
        status: "done",
        ceiling: "observe",
        started_at: clock.now(),
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("drift_event")
      .values({
        run_id: runId,
        entitlement_id: entitlementId,
        kind: "missing",
        grant_id: grantId,
        detected_at: clock.now(),
      })
      .execute();

    const compensation = await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId,
        idempotencyKey: `sync_grant:${grantId}:compensate:1:1:1`,
        requestedBy: null,
        payload: {
          compensation: true,
          externalId: "12",
          login: "alice@example.com",
          exactIdOnly: true,
          previousExternalIds: [],
          externalRef: { object: ROLE, level: "member", maxLevel: "owner" },
          service: false,
        },
      }),
    );
    expect(await waitTask(Number(compensation.id))).toMatchObject({
      status: "done",
      result: { status: "active", result: "noop" },
    });
    expect(memberOf(stub, "12")).toMatchObject({ orgRole: "member", teams: ["backend-core"] });

    // The repair that follows grants, so the mode of the access still holds it back.
    expect(await newestTask(sentry, "sync_grant")).toMatchObject({
      status: "done",
      result: { status: "skipped" },
    });
    expect(memberOf(stub, "13")).toMatchObject({ orgRole: "member", teams: ["backend-core"] });
    expect(writesOf(stub)).toHaveLength(1);
    expect(await accountsOf(sentry, personId)).toMatchObject([{ external_id: "13" }]);
  } finally {
    await sentry.stop();
  }
}, 120_000);

// Keeps every role change in flight until it is let through.
function holdRoleChange(stub: SentryStub) {
  let enter = () => {};
  let release = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { fetch } = stub;
  stub.fetch = async (url, init) => {
    if (init.method === "PUT") {
      enter();
      await released;
    }
    return fetch(url, init);
  };
  return { entered, release };
}

it("refuses to link an account to another person while its role is being changed", async () => {
  const stub = createSentryStub();
  const roleChange = holdRoleChange(stub);
  const sentry = await startSentry(stub, stub.connection);
  const { clock, db, system, admin } = sentry;

  try {
    const { personId } = await linkAlice(sentry);
    const grantId = await grantRole(sentry, personId);
    const other = await sentry.person("alicia");
    addAgain(stub);
    await sentry.refresh();
    const { id: accountId } = await db
      .selectFrom("external_account")
      .select("id")
      .where("system_id", "=", system.id)
      .where("external_id", "=", "41")
      .where("person_id", "is", null)
      .executeTakeFirstOrThrow();

    const synced = syncGrant(sentry, grantId);
    await Promise.race([roleChange.entered, synced]);
    await expect(
      changeManualAccountLink(db, admin, Number(accountId), Number(other), "link", {
        identitySystem: IDP,
        clock,
      }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "account_linked" } });
    expect(await accountsOf(sentry, other)).toEqual([]);

    roleChange.release();
    expect(await synced).toMatchObject({ status: "done" });
    expect(await accountsOf(sentry, personId)).toEqual([{ id: accountId, external_id: "41" }]);
  } finally {
    roleChange.release();
    await sentry.stop();
  }
}, 120_000);

it("does not disable a member while their role is being changed for another person", async () => {
  const stub = createSentryStub();
  const roleChange = holdRoleChange(stub);
  const sentry = await startSentry(stub, stub.connection);
  const { db, system } = sentry;

  try {
    const { personId } = await linkAlice(sentry);
    // Both accounts are gone, and their address leads to the same new member.
    const other = await sentry.person("alicia");
    await db
      .insertInto("external_account")
      .values({
        system_id: system.id,
        external_id: "77",
        login: "alice@example.com",
        person_id: other,
      })
      .execute();
    const grantId = await grantRole(sentry, other);
    addAgain(stub);

    const synced = syncGrant(sentry, grantId);
    await Promise.race([roleChange.entered, synced]);
    await offboard(sentry, personId);
    const refused = await waitFor(async () => {
      const row = await db
        .selectFrom("outbox_task")
        .select(["status", "result"])
        .where("operation", "=", "disable_account")
        .executeTakeFirst();
      return row?.result ? row : undefined;
    });
    expect(refused).toMatchObject({
      status: "queued",
      result: { kind: "retryable", code: "system_unavailable" },
    });

    roleChange.release();
    expect(await synced).toMatchObject({ status: "done" });
    expect(await newestTask(sentry, "disable_account")).toMatchObject({
      status: "failed",
      result: { kind: "permanent", code: "email_mismatch" },
    });
    expect(memberOf(stub, "41")?.orgRole).toBe("admin");
    expect(await accountsOf(sentry, other)).toMatchObject([{ external_id: "41" }]);
    expect(writesOf(stub)).toEqual(["PUT /api/0/organizations/example-org/members/41/"]);
  } finally {
    roleChange.release();
    await sentry.stop();
  }
}, 120_000);

async function auditDetails({ db }: Sentry, action: string, objectId: string) {
  const events = await db
    .selectFrom("audit_event")
    .select("details")
    .where("action", "=", action)
    .where("object_id", "=", objectId)
    .orderBy("id")
    .execute();
  return events.map(({ details }) => details);
}

// Disabled account 12 and an open drift for the team it holds without a grant.
async function seedExtraTeam({ clock, db, system }: Sentry) {
  const { id: accountId } = await db
    .updateTable("external_account")
    .set({ disabled_at: clock.now() })
    .where("system_id", "=", system.id)
    .where("external_id", "=", "12")
    .returning("id")
    .executeTakeFirstOrThrow();
  const { id: entitlementId } = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "team-backend-core",
      name: "Backend Core",
      external_ref: JSON.stringify({ object: BACKEND }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const { id: runId } = await db
    .insertInto("reconcile_run")
    .values({
      system_id: system.id,
      status: "done",
      ceiling: "observe",
      started_at: clock.now(),
      finished_at: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const { id: driftId } = await db
    .insertInto("drift_event")
    .values({
      run_id: runId,
      entitlement_id: entitlementId,
      kind: "extra",
      external_account_id: accountId,
      detected_at: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { accountId, driftId };
}

async function expectDisappeared(sentry: Sentry, driftId: string): Promise<void> {
  expect(
    await sentry.db
      .selectFrom("drift_event")
      .select(["resolution", "last_error"])
      .where("id", "=", driftId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ resolution: "disappeared", last_error: null });
  const events = await auditDetails(sentry, AUDIT_ACTION.DRIFT_RESOLVED, driftId);
  expect(events).toEqual([expect.objectContaining({ reason: "disappeared", externalId: "12" })]);
  expect(events[0]).not.toHaveProperty("result");
}

it("reports the access of a removed account that is gone as disappeared", async () => {
  const stub = createSentryStub();
  const sentry = await startSentry(stub, stub.connection);
  const { db, system, administrator, outbox, waitTask } = sentry;

  try {
    // The snapshot reads member 12 and its memberships while they still exist.
    await sentry.refresh();
    const { accountId, driftId } = await seedExtraTeam(sentry);
    addAgain(stub);
    const added = memberOf(stub, "41");
    if (!added) throw new Error("The stub lost the added member");
    added.teams.push("backend-core");

    const task = await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "remove_account_access",
        systemId: system.id,
        externalAccountId: accountId,
        requestedBy: administrator,
      }),
    );
    expect(await waitTask(Number(task.id))).toMatchObject({ status: "done" });

    await expectDisappeared(sentry, driftId);
    expect(await auditDetails(sentry, ACCOUNT_OPERATION, accountId)).toEqual([
      expect.objectContaining({
        operation: "remove_account_access",
        result: "already",
        accountMissing: true,
      }),
    ]);
    expect(memberOf(stub, "41")).toMatchObject({ orgRole: "member", teams: ["backend-core"] });
    expect(writesOf(stub)).toEqual([]);
  } finally {
    await sentry.stop();
  }
}, 120_000);

// Member 12 leaves after the first read of it: before the call that read was made for reads it
// again, or only before that call removes it from its team.
function leaveAfterLookup(stub: SentryStub, before: "read" | "removal" = "read"): void {
  const { fetch } = stub;
  let reads = 0;
  stub.fetch = async (url, init) => {
    if (url.pathname.endsWith("/members/12/")) reads += 1;
    if (before === "read" ? reads === 2 : init.method === "DELETE") {
      const index = stub.members.findIndex((entry) => entry.id === "12");
      if (index !== -1) stub.members.splice(index, 1);
    }
    return fetch(url, init);
  };
}

it.each([
  ["remove_account_access", "read"],
  ["remove_account_access", "removal"],
  ["resolve_drift", "read"],
  ["resolve_drift", "removal"],
] as const)(
  "reports the access of a member who leaves during %s as disappeared, before the %s",
  async (operation, before) => {
    const stub = createSentryStub();
    // With the base role the team is the only access the snapshot reports.
    const alice = memberOf(stub, "12");
    if (!alice) throw new Error("The stub has no member 12");
    alice.orgRole = "member";
    leaveAfterLookup(stub, before);
    const sentry = await startSentry(stub, stub.connection);
    const { db, system, administrator, outbox, waitTask } = sentry;

    try {
      await sentry.refresh();
      const { accountId, driftId } = await seedExtraTeam(sentry);
      const task = await db.transaction().execute((trx) =>
        outbox.enqueue(
          trx,
          operation === "resolve_drift"
            ? { operation, driftEventId: driftId, requestedBy: administrator }
            : {
                operation,
                systemId: system.id,
                externalAccountId: accountId,
                requestedBy: administrator,
              },
        ),
      );
      expect(await waitTask(Number(task.id))).toMatchObject({ status: "done" });

      expect(memberOf(stub, "12")).toBeUndefined();
      await expectDisappeared(sentry, driftId);
      if (operation === "remove_account_access") {
        expect(await auditDetails(sentry, ACCOUNT_OPERATION, accountId)).toEqual([
          expect.objectContaining({ operation, result: "already", accountMissing: true }),
        ]);
      }
      expect(writesOf(stub)).toEqual(
        before === "removal"
          ? ["DELETE /api/0/organizations/example-org/members/12/teams/backend-core/"]
          : [],
      );
    } finally {
      await sentry.stop();
    }
  },
  120_000,
);

it("records that a member left before the offboarding could disable them", async () => {
  const stub = createSentryStub();
  leaveAfterLookup(stub);
  const sentry = await startSentry(stub, stub.connection);

  try {
    const { personId, accountId } = await linkAlice(sentry);
    await completeOffboarding(sentry, personId);

    expect(memberOf(stub, "12")).toBeUndefined();
    expect(await auditDetails(sentry, ACCOUNT_OPERATION, accountId)).toEqual([
      expect.objectContaining({
        operation: "disable_account",
        result: "already",
        accountMissing: true,
      }),
    ]);
    expect(writesOf(stub)).toEqual([]);
  } finally {
    await sentry.stop();
  }
}, 120_000);

it.each([
  ["disable_account", 1],
  ["disable_account", 2],
  ["remove_account_access", 1],
  ["remove_account_access", 2],
] as const)(
  "takes no access away with a repeated %s cancelled after read %i of the member",
  async (operation, lastRead) => {
    const stub = createSentryStub();
    const { fetch } = stub;
    const attempt = new AbortController();
    let started = false;
    let reads = 0;
    // The cleanup looks the member up once, and every revocation reads it again before its write.
    stub.fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (started && url.pathname.endsWith("/members/12/")) {
        reads += 1;
        if (reads === lastRead) attempt.abort();
      }
      return response;
    };
    const sentry = await startSentry(stub, stub.connection);
    const { clock, config, connector, db, person, system } = sentry;

    try {
      const personId =
        operation === "disable_account" ? await person("alice", "alice@example.com") : null;
      await sentry.refresh();
      // An earlier attempt has already disabled the account.
      const { accountId } = await seedExtraTeam(sentry);
      if (personId !== null) {
        await db
          .updateTable("person")
          .set({ status: "disabled", disabled_at: clock.now() })
          .where("id", "=", personId)
          .execute();
      }
      const handler = registerAccountHandlers(createOutboxRegistry(), {
        config,
        resolveConnector: () => connector,
        onSecretRejected: async () => {},
      }).getInternal(operation);
      if (!handler) throw new Error(`Missing ${operation} handler`);

      started = true;
      await expect(
        handler.execute(
          {
            id: "999001",
            operation,
            grant_id: null,
            person_id: personId,
            system_id: system.id,
            entitlement_id: null,
            notification_id: null,
            drift_event_id: null,
            payload: personId === null ? { externalAccountId: Number(accountId) } : {},
            idempotency_key: `${operation}:cancelled`,
            status: "queued",
            attempts: 1,
            last_error: null,
            result: null,
            requested_by: null,
            created_at: clock.now(),
            finished_at: null,
          },
          { db, clock, signal: attempt.signal, attempt: 1, retryCount: 0, retryLimit: 1 },
        ),
      ).rejects.toMatchObject({ kind: "retryable", code: "system_unavailable" });
      expect(reads).toBe(lastRead);
      expect(writesOf(stub)).toEqual([]);
    } finally {
      await sentry.stop();
    }
  },
  120_000,
);
