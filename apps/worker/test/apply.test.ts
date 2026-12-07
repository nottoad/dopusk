import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  createKeycloakConnectorSchema,
  KEYCLOAK_CONNECTOR_SCHEMA,
  type KeycloakClientRoleRef,
  type KeycloakExternalRef,
} from "@dopusk/connector-keycloak";
import {
  type Connector,
  ConnectorError,
  type ConnectorSchema,
  type ConnectorSchemaMap,
  type ExternalObject,
  type MutationResult,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type CatalogOptions,
  createEntitlement,
  createOutbox,
  enforceDrift,
  enqueueOutboxTask,
  getCatalogItem,
  getEntitlementDetail,
  listAdminCatalog,
  requestSystemRefresh,
  retryEntitlementApply,
  type UserActor,
  updateEntitlement,
} from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  collectConfigSecretValues,
  createDefaultConnectorRegistry,
  createSystemConnectorResolver,
  createWorker,
} from "../src/index";

interface GroupState {
  realmRoles: Set<string>;
  clientRoles: Set<string>;
}

function clientRoleKey(entry: KeycloakClientRoleRef): string {
  return `${entry.client}:${entry.role}`;
}

function parseClientRoleKey(key: string): KeycloakClientRoleRef {
  const idx = key.indexOf(":");
  return { client: key.slice(0, idx), role: key.slice(idx + 1) };
}

class StubApplyConnector implements Connector<KeycloakExternalRef> {
  private readonly schema: ConnectorSchema<KeycloakExternalRef>;
  readonly groups = new Map<string, GroupState>();
  readonly knownRealmRoles = new Set<string>(["app-viewer", "app-editor"]);
  readonly knownClientRoles = new Set<string>([
    "sample-app:sample-reader",
    "sample-app:sample-writer",
  ]);
  readonly ensureCalls: KeycloakExternalRef[] = [];
  readonly membership = new FakeConnector();
  nextError: ConnectorError | null = null;

  constructor(schema: ConnectorSchema<KeycloakExternalRef>) {
    this.schema = schema;
  }

  describe(): ConnectorSchema<KeycloakExternalRef> {
    return this.schema;
  }

  async check() {
    return { reachable: true as const, missingPermissions: [], warnings: [] };
  }

  async listObjects(): Promise<readonly ExternalObject[]> {
    return [
      ...(await this.membership.listObjects()).filter((object) => object.kind === "account"),
      ...[...this.knownRealmRoles].map((role) => ({
        kind: "role" as const,
        externalId: `realm:${role}`,
        name: role,
        attrs: {},
      })),
      ...[...this.groups].map(([object, state]) => ({
        kind: "group" as const,
        externalId: object,
        name: object,
        attrs: {
          realmRoles: [...state.realmRoles],
          clientRoles: [...state.clientRoles].map(parseClientRoleKey),
        },
      })),
    ];
  }

  async listMembers(object: string) {
    return this.membership.groups.has(object) ? this.membership.listMembers(object) : [];
  }

  grant(...args: Parameters<FakeConnector["grant"]>) {
    return this.membership.grant(...args);
  }

  async revoke() {
    return { result: "already" as const };
  }

  async ensureEntitlement(ref: KeycloakExternalRef): Promise<MutationResult> {
    this.ensureCalls.push(ref);
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = null;
      throw err;
    }

    const desiredRealm = new Set(ref.realmRoles ?? []);
    const desiredClient = new Set((ref.clientRoles ?? []).map(clientRoleKey));

    for (const role of desiredRealm) {
      if (!this.knownRealmRoles.has(role)) {
        throw new ConnectorError(
          "permanent",
          "role_missing",
          `Keycloak realm role "${role}" not found (internal debug text)`,
        );
      }
    }
    for (const key of desiredClient) {
      if (!this.knownClientRoles.has(key)) {
        throw new ConnectorError(
          "permanent",
          "role_missing",
          `Keycloak client role "${key}" not found (internal debug text)`,
        );
      }
    }

    let state = this.groups.get(ref.object);
    let groupCreated = false;
    if (!state) {
      state = { realmRoles: new Set(), clientRoles: new Set() };
      this.groups.set(ref.object, state);
      this.membership.groups.set(ref.object, ref.object);
      groupCreated = true;
    }

    const addedRealm = [...desiredRealm].filter((r) => !state.realmRoles.has(r)).sort();
    const removedRealm = [...state.realmRoles].filter((r) => !desiredRealm.has(r)).sort();
    const addedClient = [...desiredClient]
      .filter((k) => !state.clientRoles.has(k))
      .sort()
      .map(parseClientRoleKey);
    const removedClient = [...state.clientRoles]
      .filter((k) => !desiredClient.has(k))
      .sort()
      .map(parseClientRoleKey);

    state.realmRoles = desiredRealm;
    state.clientRoles = desiredClient;

    if (
      !groupCreated &&
      addedRealm.length === 0 &&
      removedRealm.length === 0 &&
      addedClient.length === 0 &&
      removedClient.length === 0
    ) {
      return { result: "already" };
    }

    return {
      result: "changed",
      details: {
        object: ref.object,
        groupCreated,
        added: { realmRoles: addedRealm, clientRoles: addedClient },
        removed: { realmRoles: removedRealm, clientRoles: removedClient },
      },
    };
  }
}

async function waitForTaskDoneOrFailed(tdb: TestDatabase, taskId: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "status", "attempts", "last_error", "result"])
      .where("id", "=", taskId)
      .executeTakeFirstOrThrow();
    if (
      (row.status === "done" || row.status === "failed") &&
      !row.last_error?.startsWith("[outbox failure handler pending]")
    ) {
      return row;
    }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for outbox_task ${taskId}`);
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting for condition");
}

describe("worker apply_entitlement handler", () => {
  let tdb: TestDatabase;
  let kcSystemId: string;
  let gitlabSystemId: string;
  let adminActor: UserActor;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let worker: ReturnType<typeof createWorker>;
  let config: ReturnType<typeof loadConfig>;
  let clock: ManualClock;
  let kcConnector: StubApplyConnector;
  let catalogOptions: CatalogOptions;
  let webhookStub: ReturnType<typeof Bun.serve>;
  const receivedNotifications: Array<{ message: string }> = [];

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    await tdb.ownerDb
      .insertInto("setting")
      .values({ key: "defaultLanguage", value: JSON.stringify("en"), revision: 1 })
      .execute();

    webhookStub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as { message?: string };
        receivedNotifications.push({ message: body.message ?? "" });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const kcSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "keycloak-main", name: "Keycloak Main", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    kcSystemId = kcSys.id;

    const glSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "gitlab-main", name: "GitLab Main", connector_type: "gitlab", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    gitlabSystemId = glSys.id;

    const adminPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "kuznetsov",
        full_name: "Oleg Kuznetsov",
        email: "oleg.kuznetsov@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    adminActor = {
      kind: "user",
      userId: "auth-admin-1",
      personId: Number(adminPerson.id),
      login: "kuznetsov",
      role: "admin",
      locale: "en",
    };

    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-main",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_SECRET: "kc-apply-test-secret",
        GL_TOKEN: "glpat-apply-test-token",
        OPS_WEBHOOK_URL: `http://127.0.0.1:${webhookStub.port}/hook`,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-main",
          "outbox:",
          "  retryLimit: 1",
          "  retryDelay: 1s",
          "  retryDelayMax: 1s",
          "notify:",
          "  channels:",
          "    - name: ops-alerts",
          "      adapter: pachka",
          "      webhookUrlEnv: OPS_WEBHOOK_URL",
          "  routes:",
          '    "*": ops-alerts',
          "systems:",
          "  - code: keycloak-main",
          "    name: Keycloak Main",
          "    type: keycloak",
          "    reconcileCeiling: enforce",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "      forbiddenRoles:",
          "        realm:",
          "          - realm-admin-custom",
          "    secrets:",
          "      clientSecretEnv: KC_SECRET",
          "  - code: gitlab-main",
          "    name: GitLab Main",
          "    type: gitlab",
          "    reconcileCeiling: enforce",
          "    connection:",
          "      baseUrl: https://gitlab.example.com",
          "    secrets:",
          "      tokenEnv: GL_TOKEN",
          "",
        ].join("\n"),
      },
    );

    const kcSchema = createKeycloakConnectorSchema({
      forbiddenRoles: { realm: ["realm-admin-custom"] },
    });
    kcConnector = new StubApplyConnector(kcSchema);

    clock = new ManualClock("2026-07-10T12:00:00.000Z");
    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    await startApplyWorker(config);

    const schemas: ConnectorSchemaMap = {
      "keycloak-main": kcSchema,
      "gitlab-main": KEYCLOAK_CONNECTOR_SCHEMA,
    };
    const notifier = createNotifier({ boss: apiBoss, config, outboxConfig: config.outbox });
    catalogOptions = {
      clock,
      config,
      schemas,
      outbox: createOutbox({ boss: apiBoss, outboxConfig: config.outbox }),
      notify: (trx, event) => notifier.notify(trx, event),
    };
  }, 120_000);

  async function startApplyWorker(config: ReturnType<typeof loadConfig>) {
    const secretValues = collectConfigSecretValues(config);
    const defaultResolver = createSystemConnectorResolver(
      config,
      createDefaultConnectorRegistry(clock),
      secretValues,
    );

    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      resolveConnector: (code) => (code === "keycloak-main" ? kcConnector : defaultResolver(code)),
      schedules: [],
      faviconFetch: async () => new Response(null, { status: 404 }),
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });

    await worker.start();
  }

  async function addKeycloakGroup(code: string, mode: "observe" | "enforce" = "enforce") {
    const object = `/eng/${code}`;
    const entitlement = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: kcSystemId,
        code,
        name: code,
        external_ref: { object, realmRoles: ["app-viewer"] },
        reconcile_mode: mode,
      })
      .returning(["id", "revision"])
      .executeTakeFirstOrThrow();
    return { ...entitlement, object };
  }

  async function refreshKeycloak() {
    clock.advanceBy(60_000);
    const accepted = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "keycloak-main");
    const refresh = await waitForTaskDoneOrFailed(tdb, String(accepted.taskId));
    expect(refresh.status).toBe("done");
  }

  function applyTasks(entitlementId: string) {
    return tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "requested_by", "idempotency_key"])
      .where("entitlement_id", "=", entitlementId)
      .where("operation", "=", "apply_entitlement")
      .orderBy("id", "asc")
      .execute();
  }

  function objectDrift(entitlementId: string) {
    return tdb.appDb
      .selectFrom("drift_event")
      .select(["id", "details", "last_error", "resolution"])
      .where("entitlement_id", "=", entitlementId)
      .where("kind", "=", "object")
      .executeTakeFirstOrThrow();
  }

  afterAll(async () => {
    await worker?.stop();
    await apiBoss?.stop();
    webhookStub?.stop(true);
    await tdb?.stop();
  }, 60_000);

  it("reports a real apply retry reason and clears it after success", async () => {
    const inserted = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: kcSystemId,
        code: "retry-status",
        name: "Retry Status",
        external_ref: { object: "/eng/retry-status", realmRoles: ["app-viewer"] },
        approval_class: "standard",
        term_policy: "perpetual",
        is_requestable: true,
        reconcile_mode: "observe",
      })
      .returning(["id", "revision"])
      .executeTakeFirstOrThrow();
    kcConnector.groups.set("/eng/retry-status", {
      realmRoles: new Set(["app-viewer"]),
      clientRoles: new Set(),
    });
    kcConnector.nextError = new ConnectorError("retryable", "system_unavailable", "503 temporary");
    const task = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "apply_entitlement",
        entitlementId: inserted.id,
        revision: inserted.revision,
        requestedBy: adminActor.personId,
        retryLimit: 2,
        retryDelaySeconds: 5,
      }),
    );
    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["status", "last_error"])
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      return row.status === "queued" && row.last_error !== null;
    });
    const check = async (state: "retrying" | "applied", error?: "system_unavailable") => {
      const id = Number(inserted.id);
      const [card, detail, list] = await Promise.all([
        getCatalogItem(tdb.appDb, adminActor, id, catalogOptions),
        getEntitlementDetail(tdb.appDb, adminActor, id, catalogOptions),
        listAdminCatalog(tdb.appDb, adminActor, { q: "retry-status" }, catalogOptions),
      ]);
      expect(list.items).toHaveLength(1);
      for (const item of [card, detail, list.items[0]]) {
        expect(item?.applyState).toBe(state);
        expect(item?.lastApplyError).toBe(error);
      }
    };
    await check("retrying", "system_unavailable");
    expect((await waitForTaskDoneOrFailed(tdb, task.id)).status).toBe("done");
    await check("applied");
  }, 30_000);

  it("applies new entitlement, updates roles, audits changes, notifies admins, and handles already on repeat", async () => {
    const webhookCountBefore = receivedNotifications.length;
    const created = await createEntitlement(
      tdb.appDb,
      adminActor,
      {
        system: "keycloak-main",
        code: "eng-backend",
        name: "Engineering Backend",
        externalRef: {
          object: "/eng/backend",
          realmRoles: ["app-viewer"],
          clientRoles: { "sample-app": ["sample-reader"] },
        },
        approvalClass: "standard",
        termPolicy: "perpetual",
        isRequestable: true,
        reconcileMode: "observe",
      },
      catalogOptions,
    );

    const tasksAfterCreate = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("entitlement_id", "=", String(created.id))
      .where("operation", "=", "apply_entitlement")
      .orderBy("id", "asc")
      .execute();
    expect(tasksAfterCreate).toHaveLength(1);
    const createTaskId = tasksAfterCreate[0]?.id ?? "";

    const createTask = await waitForTaskDoneOrFailed(tdb, createTaskId);
    expect(createTask.status).toBe("done");
    expect(createTask.result).toMatchObject({
      result: "changed",
      object: "/eng/backend",
      groupCreated: true,
      added: {
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      },
      removed: { realmRoles: [], clientRoles: [] },
    });

    const detailAfterCreate = await getEntitlementDetail(
      tdb.appDb,
      adminActor,
      created.id,
      catalogOptions,
    );
    expect(detailAfterCreate.applyState).toBe("applied");

    const groupCreatedAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ENTITLEMENT)
      .where("object_id", "=", String(created.id))
      .where("action", "=", AUDIT_ACTION.GROUP_CREATED)
      .executeTakeFirst();
    expect(groupCreatedAudit).toBeDefined();
    expect(groupCreatedAudit?.details).toMatchObject({
      systemCode: "keycloak-main",
      object: "/eng/backend",
      groupCreated: true,
      added: {
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      },
    });

    await waitUntil(() => receivedNotifications.length >= webhookCountBefore + 1);
    expect(receivedNotifications[webhookCountBefore]?.message).toContain(
      "Group roles changed: Engineering Backend",
    );
    expect(receivedNotifications[webhookCountBefore]?.message).toContain("Oleg Kuznetsov");

    // Edit roles: add app-editor & sample-writer, remove app-viewer & sample-reader
    clock.advanceBy(60_000);
    await updateEntitlement(
      tdb.appDb,
      adminActor,
      created.id,
      {
        revision: detailAfterCreate.revision,
        externalRef: {
          object: "/eng/backend",
          realmRoles: ["app-editor"],
          clientRoles: { "sample-app": ["sample-writer"] },
        },
        confirm: true,
      },
      catalogOptions,
    );

    const tasksAfterUpdate = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("entitlement_id", "=", String(created.id))
      .where("operation", "=", "apply_entitlement")
      .orderBy("id", "asc")
      .execute();
    expect(tasksAfterUpdate).toHaveLength(2);
    const updateTaskId = tasksAfterUpdate[1]?.id ?? "";

    const updateTask = await waitForTaskDoneOrFailed(tdb, updateTaskId);
    expect(updateTask.status).toBe("done");
    expect(updateTask.result).toMatchObject({
      result: "changed",
      groupCreated: false,
      added: {
        realmRoles: ["app-editor"],
        clientRoles: [{ client: "sample-app", role: "sample-writer" }],
      },
      removed: {
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      },
    });

    const rolesChangedAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ENTITLEMENT)
      .where("object_id", "=", String(created.id))
      .where("action", "=", AUDIT_ACTION.GROUP_ROLES_CHANGED)
      .executeTakeFirst();
    expect(rolesChangedAudit).toBeDefined();
    expect(rolesChangedAudit?.details).toMatchObject({
      groupCreated: false,
      added: {
        realmRoles: ["app-editor"],
        clientRoles: [{ client: "sample-app", role: "sample-writer" }],
      },
      removed: {
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      },
    });

    await waitUntil(() => receivedNotifications.length >= webhookCountBefore + 2);
    expect(receivedNotifications[webhookCountBefore + 1]?.message).toContain(
      "Group roles changed: Engineering Backend",
    );

    // Repeat apply (Retry) when Keycloak state already matches -> already, no new audit/notification
    const repeatTaskId = await retryEntitlementApply(
      tdb.appDb,
      adminActor,
      created.id,
      catalogOptions,
    );
    const repeatTask = await waitForTaskDoneOrFailed(tdb, String(repeatTaskId));
    expect(repeatTask.status).toBe("done");
    expect(repeatTask.result).toMatchObject({ result: "already", object: "/eng/backend" });

    await Bun.sleep(200);
    expect(receivedNotifications).toHaveLength(webhookCountBefore + 2);
    const groupAudits = await tdb.appDb
      .selectFrom("audit_event")
      .select("action")
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ENTITLEMENT)
      .where("object_id", "=", String(created.id))
      .where("action", "in", [AUDIT_ACTION.GROUP_CREATED, AUDIT_ACTION.GROUP_ROLES_CHANGED])
      .execute();
    expect(groupAudits).toHaveLength(2);
  }, 20_000);

  it("marks missing role permanent failure, notifies admins without raw text, and succeeds after retry/fix", async () => {
    const webhookCountBefore = receivedNotifications.length;
    const created = await createEntitlement(
      tdb.appDb,
      adminActor,
      {
        system: "keycloak-main",
        code: "missing-role-res",
        name: "Missing Role Resource",
        externalRef: {
          object: "/eng/missing-role",
          realmRoles: ["does-not-exist"],
        },
        approvalClass: "standard",
        termPolicy: "perpetual",
        isRequestable: true,
        reconcileMode: "observe",
      },
      catalogOptions,
    );

    const [firstTask] = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("entitlement_id", "=", String(created.id))
      .where("operation", "=", "apply_entitlement")
      .execute();

    const failedTask = await waitForTaskDoneOrFailed(tdb, firstTask?.id ?? "");
    expect(failedTask.status).toBe("failed");
    expect(failedTask.attempts).toBe(1);
    expect(failedTask.result).toEqual({ kind: "permanent", code: "role_missing" });

    const detailFailed = await getEntitlementDetail(
      tdb.appDb,
      adminActor,
      created.id,
      catalogOptions,
    );
    expect(detailFailed.applyState).toBe("failed");

    await waitUntil(() => receivedNotifications.length >= webhookCountBefore + 1);
    const failureMsg = receivedNotifications[webhookCountBefore]?.message ?? "";
    expect(failureMsg).toContain("Resource not applied: Missing Role Resource");
    expect(failureMsg).toContain("role or client not found in the system");
    expect(failureMsg).not.toContain("internal debug text");

    // Suppose the missing role is created externally in Keycloak, then admin clicks Retry
    kcConnector.knownRealmRoles.add("does-not-exist");
    const retryTaskId = await retryEntitlementApply(
      tdb.appDb,
      adminActor,
      created.id,
      catalogOptions,
    );
    const retryTask = await waitForTaskDoneOrFailed(tdb, String(retryTaskId));
    expect(retryTask.status).toBe("done");
    expect(retryTask.result).toMatchObject({ result: "changed", groupCreated: true });

    const detailApplied = await getEntitlementDetail(
      tdb.appDb,
      adminActor,
      created.id,
      catalogOptions,
    );
    expect(detailApplied.applyState).toBe("applied");

    await waitUntil(() => receivedNotifications.length >= webhookCountBefore + 2);
  }, 20_000);

  it("blocks forbidden role in job before calling connector and notifies on exhausted retryable failures", async () => {
    const webhookCountBefore = receivedNotifications.length;
    const insertedForbidden = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: kcSystemId,
        code: "bypassed-forbidden",
        name: "Bypassed Forbidden",
        external_ref: {
          object: "/eng/forbidden",
          realmRoles: ["realm-admin-custom"],
        },
        approval_class: "privileged",
        term_policy: "perpetual",
        is_requestable: true,
        reconcile_mode: "observe",
      })
      .returning(["id", "revision"])
      .executeTakeFirstOrThrow();

    const callsBeforeForbidden = kcConnector.ensureCalls.length;
    const forbiddenTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "apply_entitlement",
        entitlementId: insertedForbidden.id,
        revision: insertedForbidden.revision,
        requestedBy: adminActor.personId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );

    const forbiddenResult = await waitForTaskDoneOrFailed(tdb, forbiddenTask.id);
    expect(forbiddenResult.status).toBe("failed");
    expect(forbiddenResult.attempts).toBe(1);
    expect(forbiddenResult.result).toEqual({ kind: "permanent", code: "system_denied" });
    expect(kcConnector.ensureCalls).toHaveLength(callsBeforeForbidden);

    await waitUntil(() => receivedNotifications.length >= webhookCountBefore + 1);
    expect(receivedNotifications[webhookCountBefore]?.message).toContain(
      "Resource not applied: Bypassed Forbidden",
    );

    // Retryable error retries then marks failed with system_unavailable and notifies admins
    const insertedRetryable = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: kcSystemId,
        code: "retryable-fail",
        name: "Retryable Fail",
        external_ref: { object: "/eng/retryable-fail", realmRoles: ["app-viewer"] },
        approval_class: "standard",
        term_policy: "perpetual",
        is_requestable: true,
        reconcile_mode: "observe",
      })
      .returning(["id", "revision"])
      .executeTakeFirstOrThrow();

    kcConnector.nextError = new ConnectorError("retryable", "system_unavailable", "503 temporary");
    // Fail on the retry attempt too
    const origEnsure = kcConnector.ensureEntitlement.bind(kcConnector);
    kcConnector.ensureEntitlement = async () => {
      throw new ConnectorError("retryable", "system_unavailable", "503 temporary");
    };
    try {
      const retryableTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "apply_entitlement",
          entitlementId: insertedRetryable.id,
          revision: insertedRetryable.revision,
          requestedBy: adminActor.personId,
          retryLimit: 1,
          retryDelaySeconds: 1,
        }),
      );
      const retryableResult = await waitForTaskDoneOrFailed(tdb, retryableTask.id);
      expect(retryableResult.status).toBe("failed");
      expect(retryableResult.attempts).toBe(2);
      expect(retryableResult.result).toEqual({ kind: "retryable", code: "system_unavailable" });

      await waitUntil(() => receivedNotifications.length >= webhookCountBefore + 2);
      expect(receivedNotifications[webhookCountBefore + 1]?.message).toContain(
        "Resource not applied: Retryable Fail",
      );
      expect(receivedNotifications[webhookCountBefore + 1]?.message).toContain(
        "the system is unavailable",
      );
    } finally {
      kcConnector.ensureEntitlement = origEnsure;
      kcConnector.nextError = null;
    }

    // System without ensureEntitlement (GitLab) skips cleanly
    const insertedGl = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: gitlabSystemId,
        code: "gl-core",
        name: "GitLab Core",
        external_ref: { object: "group:platform/core", level: "developer" },
        approval_class: "standard",
        term_policy: "perpetual",
        is_requestable: true,
        reconcile_mode: "observe",
      })
      .returning(["id", "revision"])
      .executeTakeFirstOrThrow();

    const glTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "apply_entitlement",
        entitlementId: insertedGl.id,
        revision: insertedGl.revision,
        requestedBy: adminActor.personId,
      }),
    );
    const glResult = await waitForTaskDoneOrFailed(tdb, glTask.id);
    expect(glResult.status).toBe("done");
    expect(glResult.result).toEqual({ result: "skipped" });
  }, 20_000);

  for (const reason of ["system_ceiling", "global_ceiling"] as const) {
    it(`skips queued automatic apply under ${reason} and permits manual enforcement`, async () => {
      await worker.stop();
      const observedConfig =
        reason === "system_ceiling"
          ? {
              ...config,
              systems: config.systems.map((system) =>
                system.code === "keycloak-main"
                  ? { ...system, reconcileCeiling: "observe" as const }
                  : system,
              ),
            }
          : { ...config, reconcileCeiling: "observe" as const };
      try {
        await startApplyWorker(observedConfig);
        const entitlement = await addKeycloakGroup(reason.replaceAll("_", "-"));
        await refreshKeycloak();
        expect(await applyTasks(entitlement.id)).toEqual([]);
        const drift = await objectDrift(entitlement.id);
        const task = await tdb.appDb.transaction().execute((trx) =>
          enqueueOutboxTask(trx, apiBoss, {
            operation: "apply_entitlement",
            entitlementId: entitlement.id,
            revision: entitlement.revision,
            requestedBy: null,
          }),
        );
        expect(await waitForTaskDoneOrFailed(tdb, task.id)).toMatchObject({
          status: "done",
          result: { result: "skipped", reason },
        });
        expect(kcConnector.groups.has(entitlement.object)).toBe(false);
        expect(
          await getEntitlementDetail(tdb.appDb, adminActor, Number(entitlement.id), catalogOptions),
        ).toMatchObject({ applyState: "not_needed" });
        expect(await objectDrift(entitlement.id)).toMatchObject({
          last_error: null,
          resolution: null,
        });
        const skipped = await tdb.appDb
          .selectFrom("audit_event")
          .select("details")
          .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED)
          .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
          .where("object_id", "=", drift.id)
          .executeTakeFirstOrThrow();
        expect(skipped.details).toMatchObject({
          operation: "apply_entitlement",
          effectiveMode: "observe",
          skipReason: reason,
        });

        kcConnector.groups.set(entitlement.object, {
          realmRoles: new Set(["app-viewer"]),
          clientRoles: new Set(),
        });
        const manual = await enforceDrift(tdb.appDb, adminActor, Number(drift.id), {
          ...catalogOptions,
          config: observedConfig,
        });
        expect(await waitForTaskDoneOrFailed(tdb, String(manual.taskId))).toMatchObject({
          status: "done",
          result: { result: "already" },
        });
        expect(await objectDrift(entitlement.id)).toMatchObject({ resolution: "disappeared" });
      } finally {
        await worker.stop();
        await startApplyWorker(config);
      }
    }, 30_000);
  }

  it("recreates a deleted group before re-granting membership from the next snapshot", async () => {
    const entitlement = await addKeycloakGroup("recreate-group");
    kcConnector.membership.accounts.set("apply-member", "apply.member");
    const person = await tdb.appDb
      .insertInto("person")
      .values({ login: "apply.member", full_name: "Apply Member", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        person_id: person.id,
        external_id: "apply-member",
        login: "apply.member",
      })
      .execute();
    const grant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const memberTasks = () =>
      tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", grant.id)
        .execute();

    await kcConnector.ensureEntitlement({ object: entitlement.object, realmRoles: ["app-viewer"] });
    await kcConnector.grant({ externalId: "apply-member" }, { object: entitlement.object });
    await refreshKeycloak();
    expect(await applyTasks(entitlement.id)).toEqual([]);
    kcConnector.groups.delete(entitlement.object);
    kcConnector.membership.groups.delete(entitlement.object);
    kcConnector.membership.memberships.delete(entitlement.object);

    await refreshKeycloak();
    expect(await memberTasks()).toEqual([]);
    const tasks = await applyTasks(entitlement.id);
    expect(tasks).toMatchObject([
      {
        requested_by: null,
        idempotency_key: `apply_entitlement:${entitlement.id}:${entitlement.revision}`,
      },
    ]);
    expect(await waitForTaskDoneOrFailed(tdb, tasks[0]?.id ?? "")).toMatchObject({
      status: "done",
      result: { result: "changed", groupCreated: true },
    });
    expect(await objectDrift(entitlement.id)).toMatchObject({
      details: { group_missing: true },
      last_error: null,
      resolution: "enforced",
    });
    expect(kcConnector.groups.get(entitlement.object)?.realmRoles).toEqual(new Set(["app-viewer"]));
    expect(kcConnector.membership.memberships.get(entitlement.object)).toBeUndefined();

    await refreshKeycloak();
    const syncTasks = await memberTasks();
    expect(syncTasks).toHaveLength(1);
    expect((await waitForTaskDoneOrFailed(tdb, syncTasks[0]?.id ?? "")).status).toBe("done");
    expect(kcConnector.membership.memberships.get(entitlement.object)?.has("apply-member")).toBe(
      true,
    );
    expect(await applyTasks(entitlement.id)).toHaveLength(1);
  }, 30_000);

  it("pauses automatic apply after a permanent failure and aligns roles once details change", async () => {
    const entitlement = await addKeycloakGroup("repair-roles", "observe");
    await refreshKeycloak();
    kcConnector.nextError = new ConnectorError("permanent", "system_denied", "Apply denied");
    const scheduled = await tdb.appDb.transaction().execute(async (trx) => {
      await trx
        .updateTable("entitlement")
        .set({ reconcile_mode: "enforce" })
        .where("id", "=", entitlement.id)
        .execute();
      return enqueueOutboxTask(trx, apiBoss, {
        operation: "apply_entitlement",
        entitlementId: entitlement.id,
        revision: entitlement.revision,
        requestedBy: null,
      });
    });
    const first = await applyTasks(entitlement.id);
    expect(first).toHaveLength(1);
    expect(await waitForTaskDoneOrFailed(tdb, scheduled.id)).toMatchObject({
      status: "failed",
      attempts: 1,
      result: { code: "system_denied" },
    });
    const drift = await objectDrift(entitlement.id);
    expect(drift).toMatchObject({ resolution: null, last_error: "system_denied" });

    await refreshKeycloak();
    expect(await applyTasks(entitlement.id)).toEqual(first);
    kcConnector.groups.set(entitlement.object, {
      realmRoles: new Set(["app-editor"]),
      clientRoles: new Set(),
    });

    await refreshKeycloak();
    const tasks = await applyTasks(entitlement.id);
    expect(tasks).toHaveLength(2);
    expect(await waitForTaskDoneOrFailed(tdb, tasks[1]?.id ?? "")).toMatchObject({
      status: "done",
      result: { result: "changed", groupCreated: false },
    });
    expect(kcConnector.groups.get(entitlement.object)?.realmRoles).toEqual(new Set(["app-viewer"]));
    expect(await objectDrift(entitlement.id)).toMatchObject({
      id: drift.id,
      last_error: null,
      resolution: "enforced",
    });
    const resolved = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
      .where("object_id", "=", drift.id)
      .executeTakeFirstOrThrow();
    expect(resolved.details).toMatchObject({ result: "changed" });
  }, 30_000);
});
