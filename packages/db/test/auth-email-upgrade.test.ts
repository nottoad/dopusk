import { expect, it } from "bun:test";
import { join } from "node:path";
import { startPostgres } from "@dopusk/testing";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { createKysely, createServicePool } from "../src/index";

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
    await insert("legacy-email-1", " Legacy@Example.COM ");
    await insert("legacy-email-2", "legacy@example.com");

    const failed = await migrator.migrateToLatest();
    expect(failed.error).toBeDefined();
    expect(String(failed.error)).toMatch(/duplicate.*auth_user.*email/i);
    expect(String(failed.error)).toMatch(/resolve/i);

    await db.deleteFrom("auth_user").where("id", "=", "legacy-email-2").execute();
    expect((await migrator.migrateToLatest()).error).toBeUndefined();
    await expect(insert("legacy-email-3", "legacy@example.com")).rejects.toMatchObject({
      code: "23505",
    });
  } finally {
    await db.destroy();
    await postgres.stop();
  }
}, 120_000);
