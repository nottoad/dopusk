import { expect, it } from "bun:test";
import { join } from "node:path";
import { startPostgres } from "@dopusk/testing";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { createKysely, createServicePool } from "../src/index";

const DUPLICATE_CASES = [
  { id: "space", legacy: " Legacy.Space@Example.COM ", canonical: "legacy.space@example.com" },
  { id: "tab", legacy: "\tLegacy.Tab@Example.COM\t", canonical: "legacy.tab@example.com" },
  { id: "crlf", legacy: "\r\nLegacy.Crlf@Example.COM\n", canonical: "legacy.crlf@example.com" },
  {
    id: "nbsp",
    legacy: "\u00A0Legacy.Nbsp@Example.COM\u00A0",
    canonical: "legacy.nbsp@example.com",
  },
  {
    id: "em-space",
    legacy: "\u2003Legacy.Em@Example.COM\u2003",
    canonical: "legacy.em@example.com",
  },
  { id: "dotted-i", legacy: "İ@Example.COM", canonical: "i\u0307@example.com" },
  { id: "final-sigma", legacy: "ΟΣ@Example.COM", canonical: "ος@example.com" },
  { id: "case", legacy: "Legacy.Case@Example.COM", canonical: "legacy.case@example.com" },
  { id: "nfd", legacy: "Legacy.Jose\u0301@Example.COM", canonical: "legacy.jos\u00E9@example.com" },
  {
    id: "nfc-vs-nfd",
    legacy: "legacy.nfc.jos\u00E9@example.com",
    canonical: "Legacy.Nfc.Jose\u0301@Example.COM",
  },
  {
    id: "lowercase-composition",
    legacy: "Legacy.T\u0308om@Example.COM",
    canonical: "legacy.\u1E97om@example.com",
  },
] as const;

it("rejects normalized duplicate auth emails during upgrade and after migration", async () => {
  const postgres = await startPostgres();
  const db = createKysely(createServicePool({ connectionString: postgres.url }));
  try {
    const migrator = new Migrator({
      db,
      provider: new TSFileMigrationProvider({
        migrationFolder: join(import.meta.dir, "../src/migrations"),
      }),
    });
    expect((await migrator.migrateTo("020_enable_account_operation")).error).toBeUndefined();
    const insert = (id: string, email: string) =>
      db.insertInto("auth_user").values({ id, name: id, email, locale: "en" }).execute();

    for (const item of DUPLICATE_CASES) {
      const legacyId = `legacy-${item.id}-1`;
      const dupId = `legacy-${item.id}-2`;
      await insert(legacyId, item.legacy);
      await insert(dupId, item.canonical);

      const failed = await migrator.migrateToLatest();
      expect(failed.error, `expected duplicate refusal for ${item.id}`).toBeDefined();
      expect(String(failed.error)).toMatch(/duplicate.*auth_user.*email/i);
      expect(String(failed.error)).toMatch(/resolve/i);
      expect(String(failed.error)).toContain(legacyId);
      expect(String(failed.error)).toContain(dupId);
      expect(String(failed.error)).not.toContain(item.legacy);
      expect(String(failed.error)).not.toContain(item.canonical);

      await db.deleteFrom("auth_user").where("id", "=", dupId).execute();
    }

    expect((await migrator.migrateToLatest()).error).toBeUndefined();

    for (const item of DUPLICATE_CASES) {
      const row = await db
        .selectFrom("auth_user")
        .select("email")
        .where("id", "=", `legacy-${item.id}-1`)
        .executeTakeFirstOrThrow();
      expect(row.email, item.id).toBe(
        item.id === "nfc-vs-nfd" ? "legacy.nfc.jos\u00E9@example.com" : item.canonical,
      );
      await expect(insert(`legacy-${item.id}-3`, row.email)).rejects.toMatchObject({
        code: "23505",
      });
    }
  } finally {
    await db.destroy();
    await postgres.stop();
  }
}, 120_000);
