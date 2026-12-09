import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { SystemConfig } from "@dopusk/config";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { SYSTEM_GLYPHS, syncTargetSystems } from "../src/index";

function makeSystem(code: string, name: string, type = "gitlab", mark?: number): SystemConfig {
  return {
    code,
    name,
    type,
    connection: {},
    secrets: {},
    ...(mark !== undefined ? { mark } : {}),
    reconcileCeiling: "observe",
  };
}

describe("syncTargetSystems", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("preserves favicon fields on re-run and rename, initializes them to null for new systems", async () => {
    await syncTargetSystems(tdb.ownerDb, [makeSystem("kc", "Keycloak", "keycloak")]);

    const created = await tdb.ownerDb
      .selectFrom("target_system")
      .select(["id", "icon", "icon_type", "icon_at"])
      .where("code", "=", "kc")
      .executeTakeFirstOrThrow();

    expect(created.icon).toBeNull();
    expect(created.icon_type).toBeNull();
    expect(created.icon_at).toBeNull();

    const savedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const savedAt = new Date("2026-11-29T10:00:00.000Z");

    await tdb.ownerDb
      .updateTable("target_system")
      .set({
        icon: savedBytes,
        icon_type: "image/png",
        icon_at: savedAt,
      })
      .where("id", "=", created.id)
      .execute();

    await syncTargetSystems(tdb.ownerDb, [makeSystem("kc", "Corporate IdP", "keycloak")]);

    const afterRename = await tdb.ownerDb
      .selectFrom("target_system")
      .select(["name", "icon", "icon_type", "icon_at"])
      .where("code", "=", "kc")
      .executeTakeFirstOrThrow();

    expect(afterRename.name).toBe("Corporate IdP");
    expect(afterRename.icon).not.toBeNull();
    expect(Buffer.from(afterRename.icon ?? [])).toEqual(savedBytes);
    expect(afterRename.icon_type).toBe("image/png");
    expect(afterRename.icon_at?.toISOString()).toBe(savedAt.toISOString());
  });

  it("lets the configuration take over the row of a panel system that shares its code", async () => {
    await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "takeover",
        name: "Panel GitLab",
        connector_type: "gitlab",
        mark: 5,
        source: "panel",
        panel_status: "enabled",
        reconcile_ceiling: "observe",
        panel_connection_json: { baseUrl: "https://gitlab.example.com" },
        panel_scope_json: { groups: ["platform"] },
        panel_secret_refs_json: { tokenEnv: "panel-gitlab.token" },
        last_checked_at: new Date("2026-11-29T10:00:00.000Z"),
        last_check_ok: true,
      })
      .execute();

    // A configuration-only type is accepted because the row is no longer a panel system.
    await syncTargetSystems(tdb.ownerDb, [makeSystem("takeover", "Configured IdP", "keycloak")]);

    const row = await tdb.ownerDb
      .selectFrom("target_system")
      .selectAll()
      .where("code", "=", "takeover")
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      code: "takeover",
      name: "Configured IdP",
      connector_type: "keycloak",
      mark: 5,
      source: "config",
      panel_status: null,
      reconcile_ceiling: null,
      panel_connection_json: null,
      panel_scope_json: null,
      panel_secret_refs_json: null,
      last_checked_at: null,
      last_check_ok: null,
    });
  });

  it("stores explicit mark indexes even when colliding and keeps auto-picked marks stable across renames", async () => {
    await syncTargetSystems(tdb.ownerDb, [
      makeSystem("exp-a", "Explicit Alpha", "gitlab", 3),
      makeSystem("exp-b", "Explicit Beta", "gitlab", 3),
      makeSystem("auto-a", "Auto Alpha", "gitlab"),
    ]);

    const initial = await tdb.ownerDb
      .selectFrom("target_system")
      .select(["code", "mark"])
      .where("code", "in", ["exp-a", "exp-b", "auto-a"])
      .execute();

    const initialMap = new Map(initial.map((r) => [r.code, r.mark]));
    expect(initialMap.get("exp-a")).toBe(3);
    expect(initialMap.get("exp-b")).toBe(3);
    const autoInitialMark = initialMap.get("auto-a");
    expect(autoInitialMark).toBeGreaterThanOrEqual(0);
    expect(autoInitialMark).toBeLessThan(SYSTEM_GLYPHS);

    await syncTargetSystems(tdb.ownerDb, [
      makeSystem("exp-a", "Explicit Alpha", "gitlab", 9),
      makeSystem("exp-b", "Explicit Beta", "gitlab", 3),
      makeSystem("auto-a", "Auto Alpha Renamed", "gitlab"),
    ]);

    const updated = await tdb.ownerDb
      .selectFrom("target_system")
      .select(["code", "mark", "name"])
      .where("code", "in", ["exp-a", "exp-b", "auto-a"])
      .execute();

    const updatedMap = new Map(updated.map((r) => [r.code, r]));
    expect(updatedMap.get("exp-a")?.mark).toBe(9);
    expect(updatedMap.get("exp-b")?.mark).toBe(3);
    expect(updatedMap.get("auto-a")?.name).toBe("Auto Alpha Renamed");
    expect(updatedMap.get("auto-a")?.mark).toBe(autoInitialMark);
  });

  it("assigns distinct marks in a single run, preserves them on rename, and handles a 13th system", async () => {
    // Use a fresh database instance inside this test to guarantee empty target_system state.
    const fresh = await createTestDatabase();
    try {
      const twoBatch = [makeSystem("s1", "System One"), makeSystem("s2", "System One")];
      await syncTargetSystems(fresh.ownerDb, twoBatch);

      const firstTwo = await fresh.ownerDb
        .selectFrom("target_system")
        .select(["code", "mark"])
        .orderBy("code", "asc")
        .execute();

      expect(firstTwo).toHaveLength(2);
      expect(firstTwo[0]?.mark).not.toBe(firstTwo[1]?.mark);

      await syncTargetSystems(fresh.ownerDb, [
        makeSystem("s1", "System One Renamed"),
        makeSystem("s2", "System Two Renamed"),
      ]);

      const afterRename = await fresh.ownerDb
        .selectFrom("target_system")
        .select(["code", "mark"])
        .orderBy("code", "asc")
        .execute();
      expect(afterRename).toEqual(firstTwo);

      const thirteenSystems = [
        makeSystem("s1", "System One Renamed"),
        makeSystem("s2", "System Two Renamed"),
      ];
      for (let i = 3; i <= 13; i += 1) {
        thirteenSystems.push(makeSystem(`s${i}`, `System ${i}`));
      }

      await syncTargetSystems(fresh.ownerDb, thirteenSystems);

      const allThirteen = await fresh.ownerDb
        .selectFrom("target_system")
        .select(["code", "mark"])
        .execute();
      expect(allThirteen).toHaveLength(13);
      for (const row of allThirteen) {
        expect(row.mark).toBeGreaterThanOrEqual(0);
        expect(row.mark).toBeLessThan(SYSTEM_GLYPHS);
      }
      const distinctMarks = new Set(allThirteen.map((r) => r.mark));
      expect(distinctMarks.size).toBe(SYSTEM_GLYPHS);
    } finally {
      await fresh.stop();
    }
  }, 120_000);
});
