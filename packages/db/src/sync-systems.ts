import type { SystemConfig } from "@dopusk/config";
import type { DopuskDatabase } from "./pool";

const SYS_SALT = "sys";
export const SYSTEM_GLYPHS = 12;

function hashSystemName(seed: string, salt = ""): number {
  let h = 0x811c9dc5;
  const s = salt + seed;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function pickSystemGlyph(name: string, taken: readonly number[] = []): number {
  let g = hashSystemName(name.toLowerCase(), SYS_SALT) % SYSTEM_GLYPHS;
  for (let i = 0; i < SYSTEM_GLYPHS && taken.includes(g); i += 1) {
    g = (g + 1) % SYSTEM_GLYPHS;
  }
  return g;
}

const PANEL_FIELDS_CLEARED = {
  source: "config",
  panel_status: null,
  reconcile_ceiling: null,
  panel_connection_json: null,
  panel_scope_json: null,
  panel_secret_refs_json: null,
  last_checked_at: null,
  last_check_ok: null,
} as const;

export async function syncTargetSystems(
  db: DopuskDatabase,
  systems: readonly SystemConfig[],
): Promise<void> {
  if (systems.length === 0) {
    return;
  }

  await db.transaction().execute(async (trx) => {
    const existing = await trx
      .selectFrom("target_system")
      .select(["id", "code", "mark", "source"])
      .forUpdate()
      .execute();

    const byCode = new Map(existing.map((row) => [row.code, row]));
    const takenMarks: number[] = [];

    for (const system of systems) {
      const row = byCode.get(system.code);
      if (!row) {
        continue;
      }

      const nextMark = system.mark ?? row.mark;
      await trx
        .updateTable("target_system")
        .set({
          name: system.name,
          connector_type: system.type,
          ...(system.mark !== undefined ? { mark: system.mark } : {}),
          // The configuration wins on a code conflict: the row stops being a panel system.
          ...(row.source === "panel" ? PANEL_FIELDS_CLEARED : {}),
        })
        .where("id", "=", row.id)
        .execute();
      row.mark = nextMark;
    }

    for (const row of existing) {
      takenMarks.push(row.mark);
    }
    for (const system of systems) {
      if (!byCode.has(system.code) && system.mark !== undefined) {
        takenMarks.push(system.mark);
      }
    }

    for (const system of systems) {
      if (byCode.has(system.code)) {
        continue;
      }

      const mark = system.mark ?? pickSystemGlyph(system.name, takenMarks);
      if (system.mark === undefined) {
        takenMarks.push(mark);
      }

      await trx
        .insertInto("target_system")
        .values({
          code: system.code,
          name: system.name,
          connector_type: system.type,
          mark,
        })
        .execute();
    }
  });
}
