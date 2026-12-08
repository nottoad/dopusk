import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { down, up } from "../src/migrations/028_admin_login_tokens";

describe("migration 028_admin_login_tokens", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("enforces token hash, TTL, usage, and cascade constraints and reverses cleanly", async () => {
    const db = tdb.ownerDb;

    const person = await db
      .insertInto("person")
      .values({
        login: "mig028.admin",
        full_name: "Migration 028 Admin",
        email: "mig028.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("auth_user")
      .values({
        id: "mig028-user",
        name: "Migration 028 Admin",
        email: "mig028.admin@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: person.id,
        locale: "en",
      })
      .execute();

    const now = new Date("2026-12-08T10:00:00.000Z");
    const validHash = "a".repeat(64);
    const validId = "00000000-0000-4000-8000-000000000001";

    // Valid row inserts via dopusk_app role (verifying grants)
    await tdb.appDb
      .insertInto("admin_login_token")
      .values({
        id: validId,
        user_id: "mig028-user",
        token_hash: validHash,
        created_at: now,
        expires_at: new Date(now.getTime() + 10 * 60_000),
        used_at: null,
        created_by: "cli",
      })
      .execute();

    // Rejects non-SHA-256 hex token_hash
    await expect(
      db
        .insertInto("admin_login_token")
        .values({
          id: "00000000-0000-4000-8000-000000000002",
          user_id: "mig028-user",
          token_hash: "not-a-sha256-hex-digest",
          created_at: now,
          expires_at: new Date(now.getTime() + 10 * 60_000),
          used_at: null,
          created_by: "cli",
        })
        .execute(),
    ).rejects.toThrow();

    // Rejects duplicate token_hash
    await expect(
      db
        .insertInto("admin_login_token")
        .values({
          id: "00000000-0000-4000-8000-000000000003",
          user_id: "mig028-user",
          token_hash: validHash,
          created_at: now,
          expires_at: new Date(now.getTime() + 10 * 60_000),
          used_at: null,
          created_by: "cli",
        })
        .execute(),
    ).rejects.toThrow();

    // Rejects TTL above 60 minutes
    await expect(
      db
        .insertInto("admin_login_token")
        .values({
          id: "00000000-0000-4000-8000-000000000004",
          user_id: "mig028-user",
          token_hash: "b".repeat(64),
          created_at: now,
          expires_at: new Date(now.getTime() + 61 * 60_000),
          used_at: null,
          created_by: "cli",
        })
        .execute(),
    ).rejects.toThrow();

    // Rejects expires_at <= created_at
    await expect(
      db
        .insertInto("admin_login_token")
        .values({
          id: "00000000-0000-4000-8000-000000000005",
          user_id: "mig028-user",
          token_hash: "c".repeat(64),
          created_at: now,
          expires_at: now,
          used_at: null,
          created_by: "cli",
        })
        .execute(),
    ).rejects.toThrow();

    // Rejects used_at earlier than created_at
    await expect(
      db
        .insertInto("admin_login_token")
        .values({
          id: "00000000-0000-4000-8000-000000000006",
          user_id: "mig028-user",
          token_hash: "d".repeat(64),
          created_at: now,
          expires_at: new Date(now.getTime() + 10 * 60_000),
          used_at: new Date(now.getTime() - 1000),
          created_by: "cli",
        })
        .execute(),
    ).rejects.toThrow();

    // Rejects blank created_by
    await expect(
      db
        .insertInto("admin_login_token")
        .values({
          id: "00000000-0000-4000-8000-000000000007",
          user_id: "mig028-user",
          token_hash: "e".repeat(64),
          created_at: now,
          expires_at: new Date(now.getTime() + 10 * 60_000),
          used_at: null,
          created_by: "   ",
        })
        .execute(),
    ).rejects.toThrow();

    // Deleting auth_user cascades to admin_login_token
    await db.deleteFrom("auth_user").where("id", "=", "mig028-user").execute();
    const remaining = await db
      .selectFrom("admin_login_token")
      .select("id")
      .where("id", "=", validId)
      .execute();
    expect(remaining).toHaveLength(0);

    // down() drops the table cleanly, and up() restores it with grants
    await down(db);
    const afterDown = await sql<{ exists: string | null }>`
      SELECT to_regclass('public.admin_login_token') AS exists
    `.execute(db);
    expect(afterDown.rows[0]?.exists).toBeNull();

    await up(db);
    const afterUp = await sql<{ exists: string | null }>`
      SELECT to_regclass('public.admin_login_token') AS exists
    `.execute(db);
    expect(afterUp.rows[0]?.exists).toBe("admin_login_token");
  });
});
