import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";

const REPO_ROOT = join(import.meta.dir, "../../..");
const CLI_MAIN = join(REPO_ROOT, "apps/cli/src/main.ts");
const CONFIG_PATH = join(REPO_ROOT, "config.example.yaml");

function verifyAudit(db: TestDatabase) {
  const proc = Bun.spawnSync([process.execPath, "run", CLI_MAIN, "audit", "verify"], {
    cwd: REPO_ROOT,
    env: {
      DOPUSK_ENV: "test",
      DOPUSK_CONFIG: CONFIG_PATH,
      DOPUSK_DATABASE_URL: db.url,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

const event = {
  actor_kind: "system",
  actor_login: "system",
  action: "test.created",
  object_type: "person",
};

async function insertAuditEvents(db: TestDatabase) {
  const [first, second, third] = await db.appDb
    .insertInto("audit_event")
    .values([event, event, event])
    .returning("id")
    .execute();
  if (!first || !second || !third) {
    throw new Error("Expected three audit events");
  }
  return [first, second, third] as const;
}

describe("dopusk audit verify", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);

  beforeEach(async () => {
    await db.ownerDb.transaction().execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx);
      await sql`TRUNCATE TABLE audit_event RESTART IDENTITY`.execute(trx);
      await sql`
        UPDATE dopusk_audit.chain_head
        SET chain_position = 0, event_id = NULL, event_hash = NULL
      `.execute(trx);
    });
  });

  afterAll(async () => {
    await db?.stop();
  }, 60_000);

  it("verifies an empty journal and a journal after batched, rolled back, and concurrent inserts", async () => {
    expect(verifyAudit(db).exitCode).toBe(0);
    const [existing] = await insertAuditEvents(db);
    const ignored = await sql<{
      id: string;
    }>`
      INSERT INTO audit_event (id, actor_kind, actor_login, action, object_type)
      OVERRIDING SYSTEM VALUE VALUES (${existing.id}, 'system', 'system', 'test.created', 'person')
      ON CONFLICT (id) DO NOTHING RETURNING id
    `.execute(db.appDb);
    expect(ignored.rows).toEqual([]);
    await expect(
      db.appDb.transaction().execute(async (trx) => {
        await trx.insertInto("audit_event").values(event).execute();
        throw new Error("cancel audit transaction");
      }),
    ).rejects.toThrow("cancel audit transaction");
    const parallel = await Promise.all(
      Array.from({ length: 10 }, () =>
        db.appDb
          .transaction()
          .execute((trx) => trx.insertInto("audit_event").values(event).execute()),
      ),
    );
    expect(parallel).toHaveLength(10);
    expect(await db.appDb.selectFrom("audit_event").select("id").execute()).toHaveLength(13);

    const outcome = verifyAudit(db);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Audit chain verified");
  });

  it("exits with the first altered event ID", async () => {
    const [, altered, later] = await insertAuditEvents(db);
    await db.ownerDb.transaction().execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx);
      await trx
        .updateTable("audit_event")
        .set({ details: '{"edited":true}' })
        .where("id", "in", [altered.id, later.id])
        .execute();
    });

    const outcome = verifyAudit(db);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain(`audit_event id ${altered.id}.`);
  });

  it("reports the altered event if its position is changed", async () => {
    const [, , tail] = await insertAuditEvents(db);
    await db.ownerDb.transaction().execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx);
      await trx
        .updateTable("audit_event")
        .set({ chain_position: "5" })
        .where("id", "=", tail.id)
        .execute();
    });

    const outcome = verifyAudit(db);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain(`audit_event id ${tail.id}.`);
  });

  it.each([1, 2] satisfies (1 | 2)[])(
    "exits with the missing event ID after deletion at index %i",
    async (index) => {
      const events = await insertAuditEvents(db);
      const missing = events[index];
      await db.ownerDb.transaction().execute(async (trx) => {
        await sql`SET LOCAL session_replication_role = replica`.execute(trx);
        await trx.deleteFrom("audit_event").where("id", "=", missing.id).execute();
      });

      const outcome = verifyAudit(db);
      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain(`audit_event id ${missing.id}.`);
      await insertAuditEvents(db);
      const afterAppend = verifyAudit(db);
      expect(afterAppend.exitCode).toBe(1);
      expect(afterAppend.stderr).toContain(`audit_event id ${missing.id}.`);
    },
  );
});
