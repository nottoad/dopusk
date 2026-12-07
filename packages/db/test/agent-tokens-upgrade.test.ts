import { expect, it } from "bun:test";
import { join } from "node:path";
import { startPostgres } from "@dopusk/testing";
import { sql } from "kysely";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { createKysely, createServicePool, migrateToLatest } from "../src/index";

it("adds scoped agent credentials to a populated database without changing the audit chain", async () => {
  const postgres = await startPostgres();
  const db = createKysely(createServicePool({ connectionString: postgres.url }));
  try {
    const migrator = new Migrator({
      db,
      provider: new TSFileMigrationProvider({
        migrationFolder: join(import.meta.dir, "../src/migrations"),
      }),
    });
    expect((await migrator.migrateTo("007_audit_hash_chain")).error).toBeUndefined();
    const { id: personId } = await db
      .insertInto("person")
      .values({ login: "migration-fixture", full_name: "Migration Fixture", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const userId = crypto.randomUUID();
    await db
      .insertInto("auth_user")
      .values({
        id: userId,
        person_id: personId,
        name: "Migration Fixture",
        email: "migration@example.com",
        locale: "en",
      })
      .execute();
    const event = await db
      .insertInto("audit_event")
      .values({
        actor_kind: "user",
        actor_id: personId,
        actor_login: "migration-fixture",
        action: "request.sent",
        object_type: "request",
      })
      .returning(["id", "event_hash"])
      .executeTakeFirstOrThrow();

    expect(await migrateToLatest(db)).toContainEqual({
      migrationName: "008_agent_tokens",
      direction: "Up",
      status: "Success",
    });
    expect(
      await db
        .selectFrom("auth_user")
        .select("person_id")
        .where("id", "=", userId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ person_id: personId });
    expect(
      await db
        .selectFrom("audit_event")
        .select(["id", "event_hash"])
        .where("id", "=", event.id)
        .executeTakeFirstOrThrow(),
    ).toEqual(event);
    expect((await sql`SELECT dopusk_audit.first_broken_event() AS id`.execute(db)).rows).toEqual([
      { id: null },
    ]);

    const id = crypto.randomUUID();
    const digest = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    const insert = (expiresAt: string, hash = digest) =>
      sql`
        INSERT INTO agent_token (id, person_id, auth_user_id, token_hash, scopes, created_at, expires_at)
        VALUES (${id}, ${personId}, ${userId}, ${hash}, ARRAY['mcp:read'], '2026-07-01T10:00:00Z', ${expiresAt})
      `.execute(db);
    await expect(insert("infinity")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("2026-09-30T10:00:00Z")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("2026-07-31T10:00:00Z", "fixture-opaque-value")).rejects.toMatchObject({
      code: "23514",
    });
    await insert("2026-07-31T10:00:00Z");
  } finally {
    await db.destroy();
    await postgres.stop();
  }
}, 60_000);
