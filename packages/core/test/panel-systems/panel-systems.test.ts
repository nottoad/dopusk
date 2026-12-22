import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  type CreatePanelSystemBody,
  PANEL_SECRET_FILE_NAME_RE,
  type UpdatePanelSystemBody,
} from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { type Actor, AppError } from "../../src/index";
import {
  createPanelSystem,
  disablePanelSystem,
  enablePanelSystem,
  getPanelSystem,
  listPanelSystems,
  type PanelSystemRecord,
  type PanelSystemsSettings,
  recordPanelSystemCheck,
  updatePanelSystem,
} from "../../src/panel-systems";

interface AuditRow {
  id: string;
  action: string;
  actor_login: string;
  object_id: string | null;
  details: unknown;
}

const SETTINGS = { enabled: true, allowedHosts: ["gitlab.example.com", "*.example.com"] };
const TOKEN_VALUE = "glpat-panel-secret-value-0123456789abcdef"; // gitleaks:allow
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlMTIz"; // gitleaks:allow

async function refusal(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

describe("panel systems", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  const clock = new ManualClock("2026-06-15T12:00:00.000Z");
  let admin: Actor;
  let regular: Actor;
  let configSystemId: number;

  const gitlab: CreatePanelSystemBody = {
    code: "gitlab-main",
    name: "GitLab main",
    type: "gitlab",
    connection: {
      protectedAccounts: ["root"],
      baseUrl: "https://gitlab.example.com",
      createAccounts: false,
    },
    scope: { groups: ["platform"] },
    secretRefs: { tokenEnv: "gitlab-main.token" },
    reconcileCeiling: "observe",
  };

  // Refusal cases send shapes the API contract would stop first; core must stop them too.
  const create = (
    input: object,
    actor: Actor | null = admin,
    settings: PanelSystemsSettings = SETTINGS,
  ) => createPanelSystem(db, actor, settings, input as CreatePanelSystemBody, { clock });

  const checkedFields = (record: PanelSystemRecord) => ({
    connection: record.connection,
    scope: record.scope,
    credentialRefs: record.credentialRefs,
  });

  // A connection check runs on the fields that were read before it started.
  const check = async (id: number, ok: boolean, startedFrom?: PanelSystemRecord) => {
    const record = startedFrom ?? (await getPanelSystem(db, id));
    if (!record) {
      throw new Error(`Panel system ${id} not found`);
    }
    return recordPanelSystemCheck(db, id, checkedFields(record), ok, { clock });
  };

  const auditRows = async (objectId: number): Promise<AuditRow[]> => {
    const rows = await db
      .selectFrom("audit_event")
      .select(["id", "action", "actor_login", "object_id", "details"])
      .where("object_type", "=", "target_system")
      .where("object_id", "=", String(objectId))
      .orderBy("id")
      .execute();
    return rows.map((row) => ({
      id: row.id,
      action: row.action,
      actor_login: row.actor_login,
      object_id: row.object_id,
      details: row.details,
    }));
  };

  interface PanelAuditDetails {
    source?: unknown;
    before: Record<string, unknown> | null;
    after: Record<string, unknown>;
  }

  const detailsOf = (row: AuditRow | undefined): PanelAuditDetails => {
    if (row === undefined) {
      throw new Error("Expected an audit row");
    }
    return row.details as PanelAuditDetails;
  };

  const actionsOf = async (objectId: number): Promise<string[]> =>
    (await auditRows(objectId)).map((row) => row.action);

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    const seed = (login: string, role: "admin" | "user"): Promise<Actor> =>
      db
        .insertInto("person")
        .values({ login, full_name: login, kind: "employee", status: "active" })
        .returning(["id"])
        .executeTakeFirstOrThrow()
        .then(
          (person): Actor => ({
            kind: "user",
            userId: `u-${login}`,
            personId: Number(person.id),
            login,
            role,
          }),
        );
    admin = await seed("panel.admin", "admin");
    regular = await seed("panel.user", "user");
    configSystemId = Number(
      (
        await db
          .insertInto("target_system")
          .values({
            code: "gitlab-config",
            name: "Config GitLab",
            connector_type: "gitlab",
            mark: 3,
          })
          .returning(["id"])
          .executeTakeFirstOrThrow()
      ).id,
    );
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("stores a draft and audits its non-secret fields with the same transaction", async () => {
    const before = (await auditRows(configSystemId)).length;
    const record = await create(gitlab);

    expect(record).toMatchObject({
      code: "gitlab-main",
      name: "GitLab main",
      type: "gitlab",
      status: "draft",
      reconcileCeiling: "observe",
      connection: {
        baseUrl: "https://gitlab.example.com",
        protectedAccounts: ["root"],
        createAccounts: false,
      },
      scope: { groups: ["platform"] },
      credentialRefs: { tokenEnv: "gitlab-main.token" },
      lastCheckedAt: null,
      lastCheckOk: null,
    });
    expect(await getPanelSystem(db, record.id)).toEqual(record);
    expect((await listPanelSystems(db)).map((row) => row.id)).toEqual([record.id]);

    const rows = await auditRows(record.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "panel_system.created",
      actor_login: "panel.admin",
      object_id: String(record.id),
    });
    const created = detailsOf(rows[0]);
    expect(created.source).toBeUndefined();
    expect(created.before).toBeNull();
    const after = created.after;
    expect(after).toMatchObject({
      connectorType: "gitlab",
      panelStatus: "draft",
      reconcileCeiling: "observe",
      connection: { baseUrl: "https://gitlab.example.com" },
      scope: { groups: ["platform"] },
      credentialRefs: { tokenEnv: "gitlab-main.token" },
      lastCheckOk: null,
    });
    expect(JSON.stringify(after)).not.toContain(TOKEN_VALUE);
    expect((await auditRows(configSystemId)).length).toBe(before);
  });

  it("rolls the system back when the audit record cannot be written", async () => {
    const error = await refusal(
      create({ ...gitlab, code: "gitlab-unaudited" }, { ...admin, login: "   " }),
    );
    expect(error.code).toBe("validation");
    expect(
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab-unaudited")
        .execute(),
    ).toEqual([]);
    expect(await listPanelSystems(db)).toHaveLength(1);
  });

  it.each([
    [
      "when panel systems are disabled",
      { ...gitlab, code: "off-1" },
      "admin",
      { ...SETTINGS, enabled: false },
      "forbidden",
      "panelSystems.enabled",
    ],
    [
      "for a non-administrator",
      { ...gitlab, code: "off-2" },
      "regular",
      SETTINGS,
      "forbidden",
      undefined,
    ],
    [
      "for a configuration-only type",
      { ...gitlab, code: "off-3", type: "keycloak" },
      "admin",
      SETTINGS,
      "validation",
      "type",
    ],
    [
      "for an unknown type",
      { ...gitlab, code: "off-4", type: "gitlab-self-hosted" },
      "admin",
      SETTINGS,
      "validation",
      "type",
    ],
    [
      "for the enforce ceiling",
      { ...gitlab, code: "off-5", reconcileCeiling: "enforce" },
      "admin",
      SETTINGS,
      "validation",
      "reconcileCeiling",
    ],
    [
      "for a malformed code",
      { ...gitlab, code: "Bad Code" },
      "admin",
      SETTINGS,
      "validation",
      "code",
    ],
    [
      "for a host outside the allowlist",
      { ...gitlab, code: "off-6", connection: { baseUrl: "https://gitlab.other.test" } },
      "admin",
      SETTINGS,
      "validation",
      "connection.baseUrl",
    ],
    [
      "for a plain HTTP address",
      { ...gitlab, code: "off-7", connection: { baseUrl: "http://gitlab.example.com" } },
      "admin",
      SETTINGS,
      "validation",
      "connection.baseUrl",
    ],
    [
      "for an address with credentials",
      {
        ...gitlab,
        code: "off-8",
        connection: { baseUrl: `https://user:${TOKEN_VALUE}@gitlab.example.com` },
      },
      "admin",
      SETTINGS,
      "validation",
      "connection",
    ],
    [
      "for an IP literal",
      { ...gitlab, code: "off-9", connection: { baseUrl: "https://127.0.0.1" } },
      "admin",
      SETTINGS,
      "validation",
      "connection",
    ],
    [
      "for a secret value in the connection",
      { ...gitlab, code: "off-10", connection: { ...gitlab.connection, token: TOKEN_VALUE } },
      "admin",
      SETTINGS,
      "validation",
      "connection.token",
    ],
    [
      "for a secret value as a credential reference",
      { ...gitlab, code: "off-11", secretRefs: { tokenEnv: TOKEN_VALUE } },
      "admin",
      SETTINGS,
      "validation",
      "secretRefs.tokenEnv",
    ],
    [
      "for an unknown credential slot",
      {
        ...gitlab,
        code: "off-12",
        secretRefs: { ...gitlab.secretRefs, privateKeyEnv: "unused.key" },
      },
      "admin",
      SETTINGS,
      "validation",
      "secretRefs.privateKeyEnv",
    ],
    [
      "for a missing credential slot",
      { ...gitlab, code: "off-13", secretRefs: {} },
      "admin",
      SETTINGS,
      "validation",
      "secretRefs.tokenEnv",
    ],
    [
      "for a traversal in a credential reference",
      { ...gitlab, code: "off-14", secretRefs: { tokenEnv: "../escape" } },
      "admin",
      SETTINGS,
      "validation",
      "secretRefs.tokenEnv",
    ],
    [
      "for a connection the connector schema rejects",
      {
        ...gitlab,
        code: "off-15",
        connection: { baseUrl: "https://gitlab.example.com", createAccounts: true },
      },
      "admin",
      SETTINGS,
      "validation",
      "connection.oidcProvider",
    ],
    [
      "for a short Bearer token in a free-text field",
      {
        ...gitlab,
        code: "off-16",
        connection: { ...gitlab.connection, oidcProvider: "Bearer abcd" },
      },
      "admin",
      SETTINGS,
      "validation",
      "connection.oidcProvider",
    ],
    [
      "for a short Basic value in a free-text field",
      {
        ...gitlab,
        code: "off-17",
        connection: { ...gitlab.connection, oidcProvider: "Basic abcd" },
      },
      "admin",
      SETTINGS,
      "validation",
      "connection.oidcProvider",
    ],
  ] as const)("refuses to create a system %s", async (_case, input, who, settings, code, path) => {
    const actor = who === "regular" ? regular : admin;
    const error = await refusal(create(input, actor, settings));
    expect(error.code).toBe(code);
    if (path !== undefined) {
      expect(error.details?.issues?.map((issue) => issue.path.startsWith(path))).toContain(true);
    }
    expect(error.message).not.toContain(TOKEN_VALUE);
    expect((await listPanelSystems(db)).map((row) => row.code)).toEqual(["gitlab-main"]);
  });

  it("lets the configuration win on a code conflict and leaves its row untouched", async () => {
    const error = await refusal(create({ ...gitlab, code: "gitlab-config" }));
    expect(error.code).toBe("conflict");
    const row = await db
      .selectFrom("target_system")
      .select(["name", "connector_type", "mark"])
      .where("id", "=", String(configSystemId))
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ name: "Config GitLab", connector_type: "gitlab", mark: 3 });
    expect(await getPanelSystem(db, configSystemId)).toBeUndefined();

    const twin = await refusal(create(gitlab));
    expect(twin.code).toBe("conflict");
    expect(twin.details?.reason).toBe("system_code_taken");
    expect((await listPanelSystems(db)).map((row) => row.code)).toEqual(["gitlab-main"]);
  });

  let system: PanelSystemRecord;

  it("enables only a system whose last check succeeded", async () => {
    system = (await listPanelSystems(db))[0] as PanelSystemRecord;

    const early = await refusal(enablePanelSystem(db, admin, SETTINGS, system.id, { clock }));
    expect(early.code).toBe("conflict");
    expect(early.details?.reason).toBe("panel_system_unchecked");

    clock.advanceBy(60_000);
    const failed = (await check(system.id, false)).record;
    expect(failed).toMatchObject({
      status: "draft",
      lastCheckOk: false,
      lastCheckedAt: "2026-06-15T12:01:00.000Z",
    });
    expect(
      await refusal(enablePanelSystem(db, admin, SETTINGS, system.id, { clock })),
    ).toMatchObject({ code: "conflict", details: { reason: "panel_system_unchecked" } });

    clock.advanceBy(60_000);
    expect((await check(system.id, true)).recorded).toBe(true);
    const enabled = await enablePanelSystem(db, admin, SETTINGS, system.id, { clock });
    expect(enabled).toMatchObject({
      status: "enabled",
      lastCheckOk: true,
      lastCheckedAt: "2026-06-15T12:02:00.000Z",
    });
    expect(await getPanelSystem(db, system.id)).toEqual(enabled);

    const rows = await auditRows(system.id);
    expect(rows.map((row) => row.action)).toEqual(["panel_system.created", "panel_system.enabled"]);
    expect(detailsOf(rows[1])).toMatchObject({
      before: { panelStatus: "draft", lastCheckOk: true },
      after: { panelStatus: "enabled" },
    });
  });

  it("keeps the status for a name change and returns to draft when the connection changes", async () => {
    const renamed = await updatePanelSystem(
      db,
      admin,
      SETTINGS,
      system.id,
      { revision: system.revision, name: "GitLab primary" },
      { clock },
    );
    if ("requestId" in renamed) throw new Error("Unexpected pending request");
    expect(renamed).toMatchObject({
      status: "enabled",
      name: "GitLab primary",
      lastCheckOk: true,
      revision: system.revision + 1,
    });
    expect(await actionsOf(system.id)).toEqual([
      "panel_system.created",
      "panel_system.enabled",
      "panel_system.changed",
    ]);
    expect(detailsOf((await auditRows(system.id))[2])).toMatchObject({
      before: { name: "GitLab main", panelStatus: "enabled" },
      after: { name: "GitLab primary", panelStatus: "enabled" },
    });

    const moved = await updatePanelSystem(
      db,
      admin,
      SETTINGS,
      system.id,
      {
        revision: renamed.revision,
        connection: {
          ...gitlab.connection,
          baseUrl: "https://team.example.com",
          import: { excludeAccounts: ["service-bot"] },
        },
        scope: null,
      },
      { clock },
    );
    if ("requestId" in moved) throw new Error("Unexpected pending request");
    expect(moved).toMatchObject({
      status: "draft",
      scope: null,
      lastCheckedAt: null,
      lastCheckOk: null,
      connection: { baseUrl: "https://team.example.com", protectedAccounts: ["root"] },
      revision: renamed.revision + 1,
    });
    const rows = await auditRows(system.id);
    expect(rows).toHaveLength(4);
    expect(detailsOf(rows[3])).toMatchObject({
      before: {
        panelStatus: "enabled",
        connection: { baseUrl: "https://gitlab.example.com" },
        scope: { groups: ["platform"] },
      },
      after: {
        panelStatus: "draft",
        connection: { baseUrl: "https://team.example.com" },
        scope: null,
      },
    });
  });

  it("writes no audit and changes nothing when the same values are sent again", async () => {
    const current = (await getPanelSystem(db, system.id)) as PanelSystemRecord;
    const resends: UpdatePanelSystemBody[] = [
      { revision: current.revision, name: " GitLab primary " },
      {
        revision: current.revision,
        // jsonb and the connector schema order these keys differently.
        connection: {
          protectedAccounts: ["root"],
          import: { excludeAccounts: ["service-bot"] },
          baseUrl: "https://team.example.com",
          createAccounts: false,
        },
        scope: null,
        secretRefs: { tokenEnv: "gitlab-main.token" },
      },
      { revision: current.revision, reconcileCeiling: "observe" },
    ];
    const auditCount = (await auditRows(system.id)).length;
    for (const input of resends) {
      expect(await updatePanelSystem(db, admin, SETTINGS, system.id, input, { clock })).toEqual(
        current,
      );
    }
    expect(await auditRows(system.id)).toHaveLength(auditCount);
    expect(
      await refusal(
        updatePanelSystem(
          db,
          admin,
          SETTINGS,
          system.id,
          { revision: current.revision },
          { clock },
        ),
      ),
    ).toMatchObject({ code: "validation" });
  });

  it("refuses a change that leaves the allowlist and keeps the stored system", async () => {
    const current = (await getPanelSystem(db, system.id)) as PanelSystemRecord;
    const error = await refusal(
      updatePanelSystem(
        db,
        admin,
        SETTINGS,
        system.id,
        { revision: current.revision, connection: { baseUrl: "https://gitlab.evil.test" } },
        { clock },
      ),
    );
    expect(error.code).toBe("validation");
    expect(await getPanelSystem(db, system.id)).toEqual(current);
  });

  it("keeps a failed check on an enabled system and disables it on request", async () => {
    expect((await check(system.id, true)).recorded).toBe(true);
    const enabled = await enablePanelSystem(db, admin, SETTINGS, system.id, { clock });
    expect(enabled.status).toBe("enabled");

    clock.advanceBy(60_000);
    const failedAgain = await check(system.id, false);
    expect(failedAgain).toMatchObject({ recorded: true });
    expect(failedAgain.record).toMatchObject({ status: "enabled", lastCheckOk: false });

    const disabled = await disablePanelSystem(db, admin, system.id, { clock });
    expect(disabled).toMatchObject({ status: "disabled", lastCheckOk: false });
    const rows = await auditRows(system.id);
    expect(rows.at(-1)).toMatchObject({ action: "panel_system.disabled" });
    expect(Object.keys(detailsOf(rows.at(-1))).sort()).toEqual(["after", "before"]);
    expect(detailsOf(rows.at(-1))).toMatchObject({
      before: { panelStatus: "enabled" },
      after: { panelStatus: "disabled" },
    });
  });

  it("lets a system be disabled while panel systems are off and enabled again afterwards", async () => {
    expect((await check(system.id, true)).recorded).toBe(true);
    await enablePanelSystem(db, admin, SETTINGS, system.id, { clock });
    const off = { ...SETTINGS, enabled: false };
    const disabled = await disablePanelSystem(db, admin, system.id, { clock });
    expect(disabled.status).toBe("disabled");
    expect(await refusal(enablePanelSystem(db, admin, off, system.id, { clock }))).toMatchObject({
      code: "forbidden",
      details: { reason: "panel_systems_disabled" },
    });
    expect(
      await refusal(
        updatePanelSystem(
          db,
          admin,
          off,
          system.id,
          { revision: disabled.revision, name: "Nope" },
          { clock },
        ),
      ),
    ).toMatchObject({ code: "forbidden", details: { reason: "panel_systems_disabled" } });
    expect(await refusal(create({ ...gitlab, code: "while-off" }, admin, off))).toMatchObject({
      code: "forbidden",
      details: { reason: "panel_systems_disabled" },
    });
    expect((await enablePanelSystem(db, admin, SETTINGS, system.id, { clock })).status).toBe(
      "enabled",
    );
  });

  it("refuses to treat a configuration system as a panel system", async () => {
    for (const run of [
      () => enablePanelSystem(db, admin, SETTINGS, configSystemId, { clock }),
      () =>
        updatePanelSystem(
          db,
          admin,
          SETTINGS,
          configSystemId,
          { revision: 1, name: "Nope" },
          { clock },
        ),
      () => disablePanelSystem(db, admin, configSystemId, { clock }),
      () =>
        recordPanelSystemCheck(
          db,
          configSystemId,
          { connection: {}, scope: null, credentialRefs: {} },
          true,
          { clock },
        ),
    ]) {
      expect(await refusal(run())).toMatchObject({ code: "not_found" });
    }
    expect((await auditRows(configSystemId)).length).toBe(0);
  });

  it("refuses a scope passed inside the connection", async () => {
    const error = await refusal(
      create({
        ...gitlab,
        code: "nested-scope",
        connection: { baseUrl: "https://gitlab.example.com", scope: { groups: ["sneaky"] } },
      }),
    );
    expect(error.code).toBe("validation");
    expect(error.details?.issues?.[0]?.path).toBe("connection.scope");

    const current = (await getPanelSystem(db, system.id)) as PanelSystemRecord;
    const nested = await refusal(
      updatePanelSystem(
        db,
        admin,
        SETTINGS,
        system.id,
        {
          revision: current.revision,
          connection: { baseUrl: "https://team.example.com", scope: { groups: ["sneaky"] } },
          scope: null,
        },
        { clock },
      ),
    );
    expect(nested.code).toBe("validation");
    expect(nested.details?.issues?.[0]?.path).toBe("connection.scope");
    expect(await getPanelSystem(db, system.id)).toEqual(current);
  });

  it("re-checks the stored addresses when the allowlist narrowed", async () => {
    const legacy = { enabled: true, allowedHosts: ["legacy.example.com"] };
    const created = await create(
      {
        ...gitlab,
        code: "legacy-gitlab",
        connection: { baseUrl: "https://legacy.example.com" },
      },
      admin,
      legacy,
    );
    await check(created.id, true);
    const saved = await getPanelSystem(db, created.id);
    const narrowed = { enabled: true, allowedHosts: ["corp.example.net"] };
    const raised = await refusal(
      updatePanelSystem(
        db,
        admin,
        narrowed,
        created.id,
        { revision: created.revision, reconcileCeiling: "observe" },
        { clock },
      ),
    );
    expect(raised.code).toBe("validation");
    expect(raised.details?.issues?.[0]?.path).toBe("connection.baseUrl");
    const enabled = await refusal(enablePanelSystem(db, admin, narrowed, created.id, { clock }));
    expect(enabled.code).toBe("validation");
    expect(enabled.details?.issues?.[0]?.path).toBe("connection.baseUrl");
    expect(await getPanelSystem(db, created.id)).toEqual(saved);
    expect(saved).toMatchObject({ status: "draft", lastCheckOk: true });

    const raisedLater = await updatePanelSystem(
      db,
      admin,
      legacy,
      created.id,
      { revision: created.revision, reconcileCeiling: "observe" },
      { clock },
    );
    if ("requestId" in raisedLater) throw new Error("Unexpected pending request");
    expect(raisedLater.reconcileCeiling).toBe("observe");
    expect((await enablePanelSystem(db, admin, legacy, created.id, { clock })).status).toBe(
      "enabled",
    );
  });

  it("does not let a stale check approve a draft that changed meanwhile", async () => {
    const created = await create({
      ...gitlab,
      code: "raced-gitlab",
      connection: { baseUrl: "https://gitlab.example.com" },
    });
    const startedFrom = (await getPanelSystem(db, created.id)) as PanelSystemRecord;

    await updatePanelSystem(
      db,
      admin,
      SETTINGS,
      created.id,
      {
        revision: startedFrom.revision,
        connection: { baseUrl: "https://team.example.com" },
        secretRefs: { tokenEnv: "raced-other.token" },
      },
      { clock },
    );
    const stale = await check(created.id, true, startedFrom);
    expect(stale.recorded).toBe(false);
    expect(stale.record).toMatchObject({
      status: "draft",
      lastCheckedAt: null,
      lastCheckOk: null,
    });
    expect(
      await refusal(enablePanelSystem(db, admin, SETTINGS, created.id, { clock })),
    ).toMatchObject({ code: "conflict" });

    expect((await check(created.id, true)).recorded).toBe(true);
    expect((await enablePanelSystem(db, admin, SETTINGS, created.id, { clock })).status).toBe(
      "enabled",
    );
  });

  it.each([
    [
      "github",
      { org: "acme", appId: 123456 },
      { privateKeyEnv: "panel-github.key" },
      ["api.github.com"],
      { baseUrl: "https://api.github.com", org: "acme", appId: 123456 },
    ],
    [
      "google-workspace",
      { domain: "example.com" },
      { serviceAccountKeyEnv: "panel-google.key" },
      [],
      { domain: "example.com" },
    ],
    [
      "tailscale",
      { oauthClientId: "client-1" },
      { oauthClientSecretEnv: "panel-tailscale.key" },
      [],
      { oauthClientId: "client-1" },
    ],
    [
      "headscale",
      { baseUrl: "https://headscale.example.net" },
      { apiKeyEnv: "panel-headscale.key" },
      ["headscale.example.net"],
      { baseUrl: "https://headscale.example.net" },
    ],
  ] as const)(
    "creates a %s system and checks its address, default or fixed, against the allowlist",
    async (type, connection, secretRefs, extraHosts, expectedConnection) => {
      const input = {
        ...gitlab,
        code: `panel-${type}`,
        type,
        connection,
        scope: undefined,
        secretRefs,
      };
      const withHosts = { ...SETTINGS, allowedHosts: [...SETTINGS.allowedHosts, ...extraHosts] };
      const created = await create(input, admin, withHosts);
      expect(created).toMatchObject({
        type,
        connection: expectedConnection,
        credentialRefs: secretRefs,
      });
      if (extraHosts.length > 0) {
        const refused = await refusal(
          create({ ...input, code: `panel-${type}-again` }, admin, SETTINGS),
        );
        expect(refused.code).toBe("validation");
        expect(refused.details?.issues?.[0]?.path).toBe("connection.baseUrl");
      }
    },
  );

  it("saves a name that starts with Basic and refuses a credential as a name", async () => {
    const created = await create({ ...gitlab, code: "named-gitlab", name: "Basic Auth" });
    expect(created.name).toBe("Basic Auth");
    const renamed = await updatePanelSystem(
      db,
      admin,
      SETTINGS,
      created.id,
      { revision: created.revision, name: "Basic Auth Service" },
      { clock },
    );
    if ("requestId" in renamed) throw new Error("Unexpected pending request");
    expect(renamed.name).toBe("Basic Auth Service");

    const systems = await listPanelSystems(db);
    const auditIds = () => db.selectFrom("audit_event").select("id").orderBy("id").execute();
    const audited = await auditIds();
    // the second one is base64 of "user:pass"
    for (const name of [`Ops ${JWT}`, "Basic dXNlcjpwYXNz"]) {
      for (const run of [
        () => create({ ...gitlab, code: "leaky-gitlab", name }),
        () =>
          updatePanelSystem(
            db,
            admin,
            SETTINGS,
            created.id,
            { revision: renamed.revision, name },
            { clock },
          ),
      ]) {
        const error = await refusal(run());
        expect(error.code).toBe("validation");
        expect(error.details?.issues?.[0]?.path).toBe("name");
      }
    }
    expect(await listPanelSystems(db)).toEqual(systems);
    expect(await auditIds()).toEqual(audited);
  });

  it("keeps the credential file name allowlist strict", () => {
    expect(PANEL_SECRET_FILE_NAME_RE.test("gitlab-main.token")).toBe(true);
    for (const name of ["../escape", "sub/file", ".hidden", "Upper", "a".repeat(65), "nul\0"]) {
      expect(PANEL_SECRET_FILE_NAME_RE.test(name)).toBe(false);
    }
  });
});
