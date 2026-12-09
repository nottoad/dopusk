import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DB_APP_ROLE } from "@dopusk/config";
import { type StartedPostgres, startPostgres } from "@dopusk/testing";
import { sql } from "kysely";
import { createKysely, createServicePool, MIGRATION_NAMES, migrateToLatest } from "../src/index";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const COMMITTED_DUMP_PATH = join(REPO_ROOT, "packages/db/schema.dump.sql");
const TS_MIGRATION_RE = /\.(?:ts|mts|cts)$/;
const DECLARATION_RE = /\.d\.(?:ts|mts|cts)$/;

interface PreviousReleaseBaseline {
  tag: string;
  schemaSql: string;
  migrationNames: string[];
}

function normalizeDump(raw: string): string {
  return `${raw
    .replaceAll("\r\n", "\n")
    .split("\n")
    // PostgreSQL 17.6+/18 pg_dump emits per-run random \restrict / \unrestrict tokens.
    .filter((line) => !line.startsWith("\\restrict ") && !line.startsWith("\\unrestrict "))
    .join("\n")
    .trimEnd()}\n`;
}

function runGit(args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString("utf8").trim(),
    stderr: proc.stderr.toString("utf8").trim(),
  };
}

function readReleaseBaselineFromGitRef(ref: string): PreviousReleaseBaseline {
  const dumpResult = runGit(["show", `${ref}:packages/db/schema.dump.sql`]);
  if (!dumpResult.ok) {
    throw new Error(
      `Failed to load packages/db/schema.dump.sql from git ref "${ref}": ${dumpResult.stderr || "unknown error"}`,
    );
  }
  if (dumpResult.stdout.length === 0) {
    throw new Error(`Loaded empty packages/db/schema.dump.sql from git ref "${ref}"`);
  }

  const treeResult = runGit(["ls-tree", "--name-only", ref, "packages/db/src/migrations/"]);
  if (!treeResult.ok) {
    throw new Error(
      `Failed to list migrations from git ref "${ref}": ${treeResult.stderr || "unknown error"}`,
    );
  }

  const migrationNames = treeResult.stdout
    .split(/\r?\n/)
    .map((entry) => entry.split("/").pop() ?? "")
    .filter((name) => TS_MIGRATION_RE.test(name) && !DECLARATION_RE.test(name))
    .map((name) => name.replace(TS_MIGRATION_RE, ""))
    .sort();

  if (migrationNames.length === 0) {
    throw new Error(
      `No migration files found in git ref "${ref}" under packages/db/src/migrations/`,
    );
  }

  return {
    tag: ref,
    schemaSql: dumpResult.stdout,
    migrationNames,
  };
}

function resolvePreviousRelease(): PreviousReleaseBaseline | null {
  const tagsResult = runGit(["tag", "--list", "v*", "--sort=-v:refname", "--merged", "HEAD"]);
  if (!tagsResult.ok) {
    throw new Error(`Failed to list git release tags: ${tagsResult.stderr || "unknown error"}`);
  }
  if (tagsResult.stdout.length === 0) {
    return null;
  }

  const headTagsResult = runGit(["tag", "--points-at", "HEAD"]);
  if (!headTagsResult.ok) {
    throw new Error(`Failed to inspect HEAD git tags: ${headTagsResult.stderr || "unknown error"}`);
  }
  const headTags = new Set(
    headTagsResult.stdout.length > 0 ? headTagsResult.stdout.split(/\r?\n/) : [],
  );

  const prevTag = tagsResult.stdout
    .split(/\r?\n/)
    .find((tag) => tag.length > 0 && !headTags.has(tag));
  if (!prevTag) {
    return null;
  }

  return readReleaseBaselineFromGitRef(prevTag);
}

function assertMatchesCommittedDump(actualRaw: string, committedRaw: string): void {
  const actual = normalizeDump(actualRaw);
  const expected = normalizeDump(committedRaw);
  if (actual === expected) {
    return;
  }

  const actualLines = actual.split("\n");
  const expectedLines = expected.split("\n");
  const maxLen = Math.max(actualLines.length, expectedLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (actualLines[i] !== expectedLines[i]) {
      throw new Error(
        `Schema dump mismatch against packages/db/schema.dump.sql at line ${i + 1}:\n- expected: ${expectedLines[i] ?? "<eof>"}\n+ actual:   ${actualLines[i] ?? "<eof>"}`,
      );
    }
  }
}

async function dumpSchemaOnly(pg: StartedPostgres, connectionUrl: string): Promise<string> {
  const parsed = new URL(connectionUrl);
  const execResult = await pg.exec([
    "pg_dump",
    "--schema-only",
    "--no-owner",
    "--exclude-schema=pgboss",
    "-U",
    decodeURIComponent(parsed.username),
    parsed.pathname.slice(1),
  ]);
  if (execResult.exitCode !== 0) {
    throw new Error(`pg_dump failed (${execResult.exitCode}): ${execResult.output}`);
  }
  return execResult.output;
}

// Restoring a dump and dumping it again is not a fixed point: PostgreSQL re-prints some
// expressions (nested AND in a CHECK is flattened). Both sides of a comparison therefore
// go through the same restore cycle, so only a real schema difference is left.
async function dumpAfterRestoreCycle(
  pg: StartedPostgres,
  adminPool: ReturnType<typeof createServicePool>,
  dump: string,
  dbName: string,
): Promise<string> {
  await adminPool.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(pg.url);
  url.pathname = `/${dbName}`;
  const pool = createServicePool({ connectionString: url.toString() });
  try {
    const client = await pool.connect();
    try {
      await client.query(normalizeDump(dump));
    } finally {
      client.release(true);
    }
    return await dumpSchemaOnly(pg, url.toString());
  } finally {
    await pool.end().catch(() => {});
    await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
  }
}

async function assertSameSchemaAfterRestoreCycle(
  pg: StartedPostgres,
  adminPool: ReturnType<typeof createServicePool>,
  actualDump: string,
  committedDump: string,
): Promise<void> {
  const actual = await dumpAfterRestoreCycle(pg, adminPool, actualDump, "upgrade_cycle_actual");
  const expected = await dumpAfterRestoreCycle(
    pg,
    adminPool,
    committedDump,
    "upgrade_cycle_committed",
  );
  assertMatchesCommittedDump(actual, expected);
}

describe("git release baseline lookup", () => {
  it("extracts non-empty migrations and schema dump from a git ref and fails on missing refs", () => {
    const baseline = readReleaseBaselineFromGitRef("HEAD");
    expect(baseline.migrationNames.length).toBeGreaterThan(0);
    for (const name of baseline.migrationNames) {
      expect(MIGRATION_NAMES).toContain(name);
    }
    expect(baseline.schemaSql).toContain("CREATE TABLE public.kysely_migration");

    expect(() => readReleaseBaselineFromGitRef("refs/tags/nonexistent-release-for-test")).toThrow(
      /Failed to load packages\/db\/schema\.dump\.sql/,
    );
  });
});

describe("schema upgrade compatibility", () => {
  let pg: StartedPostgres;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    pg = await startPostgres();
    const initPool = createServicePool({ connectionString: pg.url });
    try {
      await initPool.query(`CREATE ROLE "${DB_APP_ROLE}" LOGIN`);
    } finally {
      await initPool.end();
    }
  }, 120_000);

  afterAll(async () => {
    await pg?.stop();
  }, 60_000);

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies new migrations onto the previous release schema and matches packages/db/schema.dump.sql", async () => {
    const adminPool = createServicePool({ connectionString: pg.url });
    const dbName = "upgrade_baseline_test";
    await adminPool.query(`CREATE DATABASE ${dbName}`);

    const targetUrl = new URL(pg.url);
    targetUrl.pathname = `/${dbName}`;
    const pool = createServicePool({ connectionString: targetUrl.toString() });
    const db = createKysely(pool);

    try {
      const previousRelease = resolvePreviousRelease();
      if (previousRelease) {
        // Restore the previous release's committed dump and migration history before upgrading.
        const client = await pool.connect();
        try {
          await client.query(previousRelease.schemaSql);
        } finally {
          client.release(true);
        }
        for (const name of previousRelease.migrationNames) {
          await sql`
            INSERT INTO kysely_migration (name, timestamp)
            VALUES (${name}, '2026-01-01T00:00:00.000Z')
          `.execute(db);
        }
      } else {
        // Before the first release tag exists, seed the baseline using the current migrations.
        await migrateToLatest(db);
      }

      await migrateToLatest(db);

      const actualDump = await dumpSchemaOnly(pg, targetUrl.toString());
      const committedDump = readFileSync(COMMITTED_DUMP_PATH, "utf8");
      await assertSameSchemaAfterRestoreCycle(pg, adminPool, actualDump, committedDump);
    } finally {
      await db.destroy().catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
      await adminPool.end().catch(() => {});
    }
  }, 120_000);

  it("applies only new migrations on top of a restored schema dump and fails comparison when dump differs", async () => {
    const adminPool = createServicePool({ connectionString: pg.url });
    const dbName = "upgrade_delta_test";
    await adminPool.query(`CREATE DATABASE ${dbName}`);

    const targetUrl = new URL(pg.url);
    targetUrl.pathname = `/${dbName}`;
    const pool = createServicePool({ connectionString: targetUrl.toString() });
    const db = createKysely(pool);

    const migrationDir = mkdtempSync(join(tmpdir(), "dopusk-upgrade-migrations-"));
    tempDirs.push(migrationDir);

    for (const existing of MIGRATION_NAMES) {
      writeFileSync(join(migrationDir, `${existing}.ts`), "export async function up() {}\n");
    }
    writeFileSync(
      join(migrationDir, "999_test_upgrade_column.ts"),
      [
        "export async function up(db: { schema: { alterTable: (t: string) => { addColumn: (c: string, type: string) => { execute: () => Promise<void> } } } }) {",
        '  await db.schema.alterTable("person").addColumn("upgrade_note", "text").execute();',
        "}",
        "",
      ].join("\n"),
    );

    try {
      const committedDump = readFileSync(COMMITTED_DUMP_PATH, "utf8");
      const client = await pool.connect();
      try {
        await client.query(committedDump);
      } finally {
        client.release(true);
      }

      for (const name of MIGRATION_NAMES) {
        await sql`
          INSERT INTO kysely_migration (name, timestamp)
          VALUES (${name}, '2026-01-01T00:00:00.000Z')
        `.execute(db);
      }

      const results = await migrateToLatest(db, migrationDir);
      expect(results.map((r) => ({ name: r.migrationName, status: r.status }))).toEqual([
        { name: "999_test_upgrade_column", status: "Success" },
      ]);

      const upgradedDump = await dumpSchemaOnly(pg, targetUrl.toString());
      expect(upgradedDump).toContain("upgrade_note text");
      await expect(
        assertSameSchemaAfterRestoreCycle(pg, adminPool, upgradedDump, committedDump),
      ).rejects.toThrow(/Schema dump mismatch/);
    } finally {
      await db.destroy().catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
      await adminPool.end().catch(() => {});
    }
  }, 120_000);

  it("does not depend on how a dump round trip re-prints a CHECK expression", async () => {
    const adminPool = createServicePool({ connectionString: pg.url });
    const dbName = "upgrade_reprint_test";
    await adminPool.query(`CREATE DATABASE ${dbName}`);

    const targetUrl = new URL(pg.url);
    targetUrl.pathname = `/${dbName}`;
    const pool = createServicePool({ connectionString: targetUrl.toString() });

    try {
      await pool.query(
        `CREATE TABLE reprint_probe (
           note text,
           CONSTRAINT reprint_probe_check CHECK (
             note IS NULL OR (char_length(note) BETWEEN 1 AND 8 AND note ~ '^[a-z]+$')
           )
         )`,
      );
      const dump = await dumpSchemaOnly(pg, targetUrl.toString());
      const restored = await dumpAfterRestoreCycle(pg, adminPool, dump, "upgrade_reprint_copy");

      await assertSameSchemaAfterRestoreCycle(pg, adminPool, restored, dump);
      await expect(
        assertSameSchemaAfterRestoreCycle(
          pg,
          adminPool,
          restored.replace("note text", "note character varying"),
          dump,
        ),
      ).rejects.toThrow(/Schema dump mismatch/);
    } finally {
      await pool.end().catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
      await adminPool.end().catch(() => {});
    }
  }, 120_000);
});
