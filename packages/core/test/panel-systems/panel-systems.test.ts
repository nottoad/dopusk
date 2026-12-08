import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { type Actor, AppError } from "../../src/index";
import {
  type CreatePanelSystemInput,
  createPanelSystem,
  disablePanelSystem,
  enablePanelSystem,
  getPanelSystem,
  isHostAllowedByPanelSystems,
  listPanelSystems,
  normalizePanelSystemHost,
  PANEL_SECRET_FILE_NAME_RE,
  type PanelSystemRecord,
  type PanelSystemsSettings,
  parsePanelSystemHostPattern,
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

async function refusal(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

describe("panel system host validator", () => {
  it("matches an exact host or a wildcard suffix at a label boundary", () => {
    expect(
      isHostAllowedByPanelSystems("https://GitLab.Example.COM.:8443/api", SETTINGS.allowedHosts),
    ).toBe(true);
    expect(isHostAllowedByPanelSystems("gitlab.example.com", SETTINGS.allowedHosts)).toBe(true);
    expect(isHostAllowedByPanelSystems("https://team.example.com", SETTINGS.allowedHosts)).toBe(
      true,
    );
    expect(isHostAllowedByPanelSystems("https://example.com", SETTINGS.allowedHosts)).toBe(false);
    expect(isHostAllowedByPanelSystems("https://notexample.com", SETTINGS.allowedHosts)).toBe(
      false,
    );
    expect(
      isHostAllowedByPanelSystems("https://example.com.evil.test", SETTINGS.allowedHosts),
    ).toBe(false);
    expect(normalizePanelSystemHost("https://GitLab.Example.COM.:8443/x")).toBe(
      "gitlab.example.com",
    );
    expect(parsePanelSystemHostPattern("*.Example.com.")).toBe("*.example.com");
    expect(parsePanelSystemHostPattern("*.com")).toBeNull();
    expect(parsePanelSystemHostPattern("127.0.0.1")).toBeNull();
  });

  it("fails closed on an empty or unusable allowlist and on non-HTTPS or credentialed addresses", () => {
    expect(isHostAllowedByPanelSystems("https://gitlab.example.com", [])).toBe(false);
    expect(isHostAllowedByPanelSystems("gitlab.example.com", ["*"])).toBe(false);
    for (const value of [
      "http://gitlab.example.com",
      "https://user@example.com",
      "https://user:password@example.com",
    ]) {
      expect(isHostAllowedByPanelSystems(value, ["example.com", ...SETTINGS.allowedHosts])).toBe(
        false,
      );
    }
  });

  it.each([
    "https://127.0.0.1",
    "https://127.1",
    "https://0x7f.1",
    "https://2130706433",
    "https://0.0.0.0",
    "https://192.0.2.10",
    "https://198.51.100.20",
    "https://203.0.113.30",
    "https://[::1]",
    "https://[fe80::1]",
    "https://[fd00:ec2::254]",
    "https://localhost",
    "https://gitlab.localhost",
    "https://metadata",
    "localhost",
    "https://",
    "https://gitlab..example.com",
    "gitlab.example.com:443",
    "user@example.com",
  ])("refuses the IP literal or loopback name %j even when the allowlist names it", (value) => {
    expect(
      isHostAllowedByPanelSystems(value, ["0x7f.1", "gitlab.localhost", "*.gitlab.localhost"]),
    ).toBe(false);
    expect(normalizePanelSystemHost(value)).toBeNull();
  });
  it.each([
    "https://0x7f.0.0.1..",
    "https://0x7f.1..",
    "0x7f.0.0.1..",
    "https://gitlab.example.com..",
    "https://gitlab.1..",
    "https://@example.com",
    "https://:@example.com",
    "https://gitlab.example.com\\@evil.com",
    "https:///gitlab.example.com",
    "https://gitlab.example.com\\x",
  ])("refuses the address %j that the URL parser would normalize away", (value) => {
    expect(isHostAllowedByPanelSystems(value, ["gitlab.example.com", "example.com"])).toBe(false);
    expect(normalizePanelSystemHost(value)).toBeNull();
  });
});

describe("panel systems", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  const clock = new ManualClock("2026-06-15T12:00:00.000Z");
  let admin: Actor;
  let regular: Actor;
  let configSystemId: number;

  const gitlab = {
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

  const create = (
    input: CreatePanelSystemInput,
    actor: Actor | null = admin,
    settings: PanelSystemsSettings = SETTINGS,
  ) => createPanelSystem(db, actor, settings, input, { clock });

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
    panelAction: string;
    source?: unknown;
    before: Record<string, unknown> | null;
    after: Record<string, unknown>;
  }

  const detailsOf = (row: AuditRow): PanelAuditDetails => row.details as PanelAuditDetails;

  const panelActions = async (objectId: number): Promise<string[]> =>
    (await auditRows(objectId)).map((row) => detailsOf(row).panelAction);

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
      action: "settings.changed",
      actor_login: "panel.admin",
      object_id: String(record.id),
    });
    const created = detailsOf(rows[0] as AuditRow);
    expect(created.panelAction).toBe("panel_system.created");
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
    expect((await listPanelSystems(db)).map((row) => row.code)).toEqual(["gitlab-main"]);
  });

  let system: PanelSystemRecord;

  it("enables only a system whose last check succeeded", async () => {
    system = (await listPanelSystems(db))[0] as PanelSystemRecord;

    const early = await refusal(enablePanelSystem(db, admin, SETTINGS, system.id, { clock }));
    expect(early.code).toBe("conflict");

    clock.advanceBy(60_000);
    const failed = (await check(system.id, false)).record;
    expect(failed).toMatchObject({
      status: "draft",
      lastCheckOk: false,
      lastCheckedAt: "2026-06-15T12:01:00.000Z",
    });
    expect(
      await refusal(enablePanelSystem(db, admin, SETTINGS, system.id, { clock })),
    ).toMatchObject({ code: "conflict" });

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
    expect(rows.map((row) => row.action)).toEqual(["settings.changed", "settings.changed"]);
    expect(await panelActions(system.id)).toEqual(["panel_system.created", "panel_system.enabled"]);
    expect(detailsOf(rows[1] as AuditRow)).toMatchObject({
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
      { name: "GitLab primary" },
      { clock },
    );
    expect(renamed).toMatchObject({ status: "enabled", name: "GitLab primary", lastCheckOk: true });
    expect(await panelActions(system.id)).toEqual([
      "panel_system.created",
      "panel_system.enabled",
      "panel_system.changed",
    ]);
    expect(detailsOf((await auditRows(system.id))[2] as AuditRow)).toMatchObject({
      before: { name: "GitLab main", panelStatus: "enabled" },
      after: { name: "GitLab primary", panelStatus: "enabled" },
    });

    const moved = await updatePanelSystem(
      db,
      admin,
      SETTINGS,
      system.id,
      {
        connection: {
          ...gitlab.connection,
          baseUrl: "https://team.example.com",
          import: { excludeAccounts: ["service-bot"] },
        },
        scope: null,
      },
      { clock },
    );
    expect(moved).toMatchObject({
      status: "draft",
      scope: null,
      lastCheckedAt: null,
      lastCheckOk: null,
      connection: { baseUrl: "https://team.example.com", protectedAccounts: ["root"] },
    });
    const rows = await auditRows(system.id);
    expect(rows).toHaveLength(4);
    expect(detailsOf(rows[3] as AuditRow)).toMatchObject({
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
    const resends = [
      { name: " GitLab primary " },
      {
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
      { reconcileCeiling: "observe" },
    ];
    const auditCount = (await auditRows(system.id)).length;
    for (const input of resends) {
      expect(await updatePanelSystem(db, admin, SETTINGS, system.id, input, { clock })).toEqual(
        current,
      );
    }
    expect(await auditRows(system.id)).toHaveLength(auditCount);
    expect(
      await refusal(updatePanelSystem(db, admin, SETTINGS, system.id, {}, { clock })),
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
        { connection: { baseUrl: "https://gitlab.evil.test" } },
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
    expect(rows.at(-1)).toMatchObject({ action: "settings.changed" });
    expect(detailsOf(rows.at(-1) as AuditRow).panelAction).toBe("panel_system.disabled");
    expect(detailsOf(rows.at(-1) as AuditRow)).toMatchObject({
      before: { panelStatus: "enabled" },
      after: { panelStatus: "disabled" },
    });
  });

  it("lets a system be disabled while panel systems are off and enabled again afterwards", async () => {
    expect((await check(system.id, true)).recorded).toBe(true);
    await enablePanelSystem(db, admin, SETTINGS, system.id, { clock });
    const off = { ...SETTINGS, enabled: false };
    expect((await disablePanelSystem(db, admin, system.id, { clock })).status).toBe("disabled");
    expect(await refusal(enablePanelSystem(db, admin, off, system.id, { clock }))).toMatchObject({
      code: "forbidden",
    });
    expect(
      await refusal(updatePanelSystem(db, admin, off, system.id, { name: "Nope" }, { clock })),
    ).toMatchObject({ code: "forbidden" });
    expect((await enablePanelSystem(db, admin, SETTINGS, system.id, { clock })).status).toBe(
      "enabled",
    );
  });

  it("refuses to treat a configuration system as a panel system", async () => {
    for (const run of [
      () => enablePanelSystem(db, admin, SETTINGS, configSystemId, { clock }),
      () => updatePanelSystem(db, admin, SETTINGS, configSystemId, { name: "Nope" }, { clock }),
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
        { reconcileCeiling: "observe" },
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
      { reconcileCeiling: "observe" },
      { clock },
    );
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

  it("keeps the credential file name allowlist strict", () => {
    expect(PANEL_SECRET_FILE_NAME_RE.test("gitlab-main.token")).toBe(true);
    for (const name of ["../escape", "sub/file", ".hidden", "Upper", "a".repeat(65), "nul\0"]) {
      expect(PANEL_SECRET_FILE_NAME_RE.test(name)).toBe(false);
    }
  });
});
