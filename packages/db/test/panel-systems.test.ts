import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { DopuskDatabase } from "../src/index";
import { down, up } from "../src/migrations/030_panel_systems";

interface TargetSystemRow {
  id: string;
  source: string;
  panel_status: string | null;
  reconcile_ceiling: string | null;
  panel_connection_json: unknown;
  panel_scope_json: unknown;
  panel_secret_refs_json: unknown;
  last_checked_at: Date | null;
  last_check_ok: boolean | null;
}

function assignments(values: Record<string, unknown>) {
  return sql.join(
    Object.entries(values).map(([column, value]) => sql`${sql.ref(column)} = ${sql.val(value)}`),
    sql`, `,
  );
}

function constraintOf(error: unknown): unknown {
  return error instanceof Error && "constraint" in error ? error.constraint : undefined;
}

describe("030_panel_systems migration", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function insertSystem(
    db: DopuskDatabase,
    values: Record<string, unknown>,
  ): Promise<{ id: string }> {
    const columns = Object.keys(values);
    const result = await sql<{ id: string }>`
      INSERT INTO target_system (${sql.join(
        columns.map((column) => sql.ref(column)),
        sql`, `,
      )})
      VALUES (${sql.join(
        columns.map((column) => sql.val(values[column])),
        sql`, `,
      )})
      RETURNING id
    `.execute(db);
    const row = result.rows[0];
    if (!row) throw new Error("target_system row was not returned");
    return row;
  }

  const updateSystem = (id: string, values: Record<string, unknown>) =>
    sql`UPDATE target_system SET ${assignments(values)} WHERE id = ${id}`.execute(tdb.appDb);

  async function selectSystem(id: string): Promise<TargetSystemRow | undefined> {
    const result = await sql<TargetSystemRow>`
      SELECT id, source, panel_status, reconcile_ceiling, panel_connection_json,
             panel_scope_json, panel_secret_refs_json, last_checked_at, last_check_ok
      FROM target_system WHERE id = ${id}
    `.execute(tdb.appDb);
    return result.rows[0];
  }

  let sequence = 0;
  const panelSystem = () => ({
    code: `panel-gitlab-${++sequence}`,
    name: "Panel GitLab",
    connector_type: "gitlab",
    mark: 1,
    source: "panel",
    panel_status: "draft",
    reconcile_ceiling: "off",
    panel_connection_json: JSON.stringify({ baseUrl: "https://gitlab.example.com" }),
    panel_secret_refs_json: JSON.stringify({ tokenEnv: "panel-gitlab.token" }),
  });

  it("keeps configuration rows free of panel fields", async () => {
    const { id } = await insertSystem(tdb.appDb, {
      code: "config-keycloak",
      name: "Config Keycloak",
      connector_type: "keycloak",
      mark: 2,
    });
    expect(await selectSystem(id)).toEqual({
      id,
      source: "config",
      panel_status: null,
      reconcile_ceiling: null,
      panel_connection_json: null,
      panel_scope_json: null,
      panel_secret_refs_json: null,
      last_checked_at: null,
      last_check_ok: null,
    });
    for (const patch of [{ panel_status: "draft" }, { reconcile_ceiling: "observe" }]) {
      await expect(updateSystem(id, patch)).rejects.toMatchObject({
        code: "23514",
        constraint: "target_system_panel_shape_check",
      });
    }
    await updateSystem(id, { name: "Config Keycloak 2" });
  });

  it.each(["gitlab", "github", "google-workspace", "tailscale", "headscale"])(
    "accepts a panel system of type %s with an off or observe ceiling",
    async (connectorType) => {
      for (const [ceiling, status, check] of [
        ["off", "draft", {}],
        ["observe", "enabled", { last_checked_at: new Date(), last_check_ok: true }],
        ["observe", "disabled", {}],
      ] as const) {
        await insertSystem(tdb.appDb, {
          ...panelSystem(),
          ...check,
          code: `panel-${connectorType}-${status}`,
          connector_type: connectorType,
          panel_status: status,
          reconcile_ceiling: ceiling,
        });
      }
    },
  );

  it.each([
    [{ reconcile_ceiling: "enforce" }, "target_system_reconcile_ceiling_check"],
    [{ connector_type: "keycloak" }, "target_system_panel_connector_type_check"],
    [{ connector_type: "ssh-ca" }, "target_system_panel_connector_type_check"],
    [{ connector_type: "vpn" }, "target_system_panel_connector_type_check"],
    [{ connector_type: "kubernetes" }, "target_system_panel_connector_type_check"],
    [{ connector_type: "postgres" }, "target_system_panel_connector_type_check"],
    [{ panel_status: "checked" }, "target_system_panel_status_check"],
    [{ source: "config" }, "target_system_panel_shape_check"],
    [{ panel_status: null }, "target_system_panel_shape_check"],
    [{ reconcile_ceiling: null }, "target_system_panel_shape_check"],
    [{ panel_connection_json: null }, "target_system_panel_shape_check"],
    [{ panel_connection_json: "[]" }, "target_system_panel_shape_check"],
    [{ panel_scope_json: '"teams"' }, "target_system_panel_shape_check"],
    [{ panel_secret_refs_json: null }, "target_system_panel_shape_check"],
    [{ last_checked_at: new Date(), last_check_ok: null }, "target_system_panel_shape_check"],
    [{ last_checked_at: null, last_check_ok: false }, "target_system_panel_shape_check"],
  ])("refuses the panel row %j", async (patch, constraint) => {
    const error = await insertSystem(tdb.ownerDb, { ...panelSystem(), ...patch }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "23514" });
    expect(constraintOf(error)).toBe(constraint);
  });

  it.each([
    [{ reconcile_ceiling: "enforce" }, "target_system_reconcile_ceiling_check"],
    [{ connector_type: "keycloak" }, "target_system_panel_connector_type_check"],
    [{ source: "config" }, "target_system_panel_shape_check"],
    [{ last_checked_at: new Date() }, "target_system_panel_shape_check"],
    [{ last_check_ok: false }, "target_system_panel_shape_check"],
  ])("refuses the direct update %j", async (patch, constraint) => {
    const { id } = await insertSystem(tdb.appDb, panelSystem());
    const error = await updateSystem(id, patch).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "23514" });
    expect(constraintOf(error)).toBe(constraint);
  });

  it("lets the application role record a check result, including a failed one on an enabled system", async () => {
    const { id } = await insertSystem(tdb.appDb, panelSystem());
    await updateSystem(id, { last_checked_at: new Date(), last_check_ok: true });
    await updateSystem(id, { panel_status: "enabled", reconcile_ceiling: "observe" });
    await updateSystem(id, { last_checked_at: new Date(), last_check_ok: false });
    expect(await selectSystem(id)).toMatchObject({
      panel_status: "enabled",
      reconcile_ceiling: "observe",
      last_check_ok: false,
    });
  });

  it("rolls back 030 by dropping panel systems and restores the columns on the next up", async () => {
    const config = await insertSystem(tdb.appDb, {
      code: "config-stays",
      name: "Config stays",
      connector_type: "keycloak",
      mark: 4,
    });
    await insertSystem(tdb.appDb, { ...panelSystem(), code: "panel-dropped" });

    await tdb.ownerDb.transaction().execute((trx) => down(trx));
    try {
      const remaining = await sql<{
        code: string;
      }>`SELECT code FROM target_system ORDER BY code`.execute(tdb.appDb);
      expect(remaining.rows.map((row) => row.code)).toContain("config-stays");
      expect(remaining.rows.map((row) => row.code)).not.toContain("panel-dropped");
      const columns = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'target_system' AND column_name IN ('source', 'panel_status')
      `.execute(tdb.ownerDb);
      expect(columns.rows).toEqual([]);
    } finally {
      await tdb.ownerDb.transaction().execute((trx) => up(trx));
    }

    expect(await selectSystem(config.id)).toMatchObject({ source: "config", panel_status: null });
    await insertSystem(tdb.appDb, { ...panelSystem(), code: "panel-after-up" });
  });
});
