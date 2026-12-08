import { expect, it } from "bun:test";
import { join } from "node:path";
import { startPostgres } from "@dopusk/testing";
import { sql } from "kysely";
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

it("canonicalizes person.email, replaces lower(email) index, and refuses duplicates before writing", async () => {
  const postgres = await startPostgres();
  const db = createKysely(createServicePool({ connectionString: postgres.url }));
  try {
    const migrator = new Migrator({
      db,
      provider: new TSFileMigrationProvider({
        migrationFolder: join(import.meta.dir, "../src/migrations"),
      }),
    });
    expect((await migrator.migrateTo("024_drift_account_state")).error).toBeUndefined();

    const insert = async (
      login: string,
      email: string | null,
      kind: "employee" | "guest" | "legacy" | "service" = "employee",
    ): Promise<string> => {
      const row = await db
        .insertInto("person")
        .values({ login, full_name: login, email, kind })
        .returning("id")
        .executeTakeFirstOrThrow();
      return row.id;
    };

    // Unrelated non-canonical row must stay untouched when migration refuses a duplicate.
    const untouchedId = await insert("untouched-legacy-case", " Untouched.Jose\u0301@Example.COM ");

    for (const item of DUPLICATE_CASES) {
      const firstId = await insert(`legacy-${item.id}-1`, item.legacy, "employee");
      const dupKind = item.id === "space" ? "guest" : "employee";
      const dupId = await insert(`legacy-${item.id}-2`, item.canonical, dupKind);

      const failed = await migrator.migrateToLatest();
      expect(failed.error, `expected duplicate refusal for ${item.id}`).toBeDefined();
      expect(String(failed.error)).toMatch(/duplicate.*person.*email/i);
      expect(String(failed.error)).toMatch(/resolve/i);
      expect(String(failed.error)).toContain(firstId);
      expect(String(failed.error)).toContain(dupId);
      expect(String(failed.error)).not.toContain(item.legacy);
      expect(String(failed.error)).not.toContain(item.canonical);

      const untouched = await db
        .selectFrom("person")
        .select("email")
        .where("id", "=", untouchedId)
        .executeTakeFirstOrThrow();
      expect(untouched.email).toBe(" Untouched.Jose\u0301@Example.COM ");

      await db.deleteFrom("person").where("id", "=", dupId).execute();
    }

    // Mixed ASCII case and legacy/service rows sharing canonical email with an employee are
    // normalized, and whitespace-only emails become null without colliding.
    const mixedCaseId = await insert("mixed-case-emp", "Legacy.Case@Example.COM", "employee");
    const legacySharedId = await insert("legacy-shared", " Legacy.Case@Example.COM ", "legacy");
    const serviceSharedId = await insert(
      "service-shared",
      "Legacy.Jose\u0301@Example.COM",
      "service",
    );
    const blankOneId = await insert("blank-one", " \t ", "employee");
    const blankTwoId = await insert("blank-two", "", "guest");

    expect((await migrator.migrateToLatest()).error).toBeUndefined();

    expect(
      (
        await db
          .selectFrom("person")
          .select("email")
          .where("id", "=", mixedCaseId)
          .executeTakeFirstOrThrow()
      ).email,
    ).toBe("legacy.case@example.com");

    const untouchedAfter = await db
      .selectFrom("person")
      .select("email")
      .where("id", "=", untouchedId)
      .executeTakeFirstOrThrow();
    expect(untouchedAfter.email).toBe("untouched.jos\u00E9@example.com");

    expect(
      (
        await db
          .selectFrom("person")
          .select("email")
          .where("id", "=", legacySharedId)
          .executeTakeFirstOrThrow()
      ).email,
    ).toBe("legacy.case@example.com");
    expect(
      (
        await db
          .selectFrom("person")
          .select("email")
          .where("id", "=", serviceSharedId)
          .executeTakeFirstOrThrow()
      ).email,
    ).toBe("legacy.jos\u00E9@example.com");
    expect(
      (
        await db
          .selectFrom("person")
          .select("email")
          .where("id", "=", blankOneId)
          .executeTakeFirstOrThrow()
      ).email,
    ).toBeNull();
    expect(
      (
        await db
          .selectFrom("person")
          .select("email")
          .where("id", "=", blankTwoId)
          .executeTakeFirstOrThrow()
      ).email,
    ).toBeNull();

    const { rows: indexRows } = await sql<{ indexdef: string }>`
      SELECT indexdef
      FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'person' AND indexname = 'person_email_uq'
    `.execute(db);
    expect(indexRows).toHaveLength(1);
    expect(indexRows[0]?.indexdef).toContain("(email)");
    expect(indexRows[0]?.indexdef).not.toContain("lower(");

    for (const item of DUPLICATE_CASES) {
      const row = await db
        .selectFrom("person")
        .select("email")
        .where("login", "=", `legacy-${item.id}-1`)
        .executeTakeFirstOrThrow();
      expect(row.email, item.id).toBe(
        item.id === "nfc-vs-nfd" ? "legacy.nfc.jos\u00E9@example.com" : item.canonical,
      );
      await expect(insert(`legacy-${item.id}-3`, row.email, "employee")).rejects.toMatchObject({
        code: "23505",
      });
      await expect(insert(`legacy-${item.id}-4`, row.email, "guest")).rejects.toMatchObject({
        code: "23505",
      });
    }
  } finally {
    await db.destroy();
    await postgres.stop();
  }
}, 120_000);
