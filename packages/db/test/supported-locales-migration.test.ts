import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { down, up } from "../src/migrations/034_supported_locales";

const SUPPORTED = ["en", "ru", "zh", "ja"] as const;

describe("034_supported_locales migration", () => {
  let tdb: TestDatabase;
  let seq = 0;

  beforeAll(async () => {
    tdb = await createTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function addProfile(locale: string): Promise<string> {
    seq += 1;
    const row = await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: `locale-${seq}`,
        name: `Person ${seq}`,
        email: `locale-${seq}@example.com`,
        locale,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  const localeOf = async (id: string) =>
    (
      await tdb.appDb
        .selectFrom("auth_user")
        .select("locale")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).locale;

  const constraintDefinition = async (): Promise<string> => {
    const result = await sql<{ def: string }>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'auth_user'::regclass AND conname = 'auth_user_locale_check'
    `.execute(tdb.ownerDb);
    return result.rows[0]?.def ?? "";
  };

  it.each(SUPPORTED)("stores the %s profile language", async (locale) => {
    expect(await localeOf(await addProfile(locale))).toBe(locale);
  });

  it("still rejects a language outside the supported list", async () => {
    await expect(addProfile("de")).rejects.toMatchObject({
      code: "23514",
      constraint: "auth_user_locale_check",
    });
  });

  it("returns the new languages to English on rollback, keeps the old ones, and applies again", async () => {
    const zh = await addProfile("zh");
    const ja = await addProfile("ja");
    const ru = await addProfile("ru");
    const upDefinition = await constraintDefinition();
    expect(upDefinition).toContain("'zh'");
    expect(upDefinition).toContain("'ja'");

    await tdb.ownerDb.transaction().execute((trx) => down(trx));
    try {
      expect(await localeOf(zh)).toBe("en");
      expect(await localeOf(ja)).toBe("en");
      expect(await localeOf(ru)).toBe("ru");
      expect(await constraintDefinition()).not.toBe(upDefinition);
      expect(await constraintDefinition()).not.toContain("'zh'");
      await expect(addProfile("zh")).rejects.toMatchObject({
        code: "23514",
        constraint: "auth_user_locale_check",
      });
    } finally {
      await tdb.ownerDb.transaction().execute((trx) => up(trx));
    }

    expect(await constraintDefinition()).toBe(upDefinition);
    expect(await localeOf(await addProfile("ja"))).toBe("ja");
  });
});
