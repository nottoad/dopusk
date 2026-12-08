import { describe, expect, it } from "bun:test";
import type { DB } from "@dopusk/db";
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from "kysely";
import { findEmailIdentity } from "../../src/auth";
import { normalizeEmail } from "../../src/index";

function createRecordingDb(queries: CompiledQuery[]): Kysely<DB> {
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      queries.push(compiledQuery);
      return { rows: [] };
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
  };
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection;
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  };
  return new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

describe("normalizeEmail and findEmailIdentity", () => {
  it.each([
    ["ascii spaces", " User@Example.COM ", "user@example.com"],
    ["tabs", "\tUser@Example.COM\t", "user@example.com"],
    ["newlines", "\r\nUser@Example.COM\n", "user@example.com"],
    ["non-breaking spaces", "\u00A0User@Example.COM\u00A0", "user@example.com"],
    ["mixed case", "Mixed.Case@Example.COM", "mixed.case@example.com"],
    ["NFD to NFC", "Jose\u0301@Example.COM", "jos\u00E9@example.com"],
    ["NFC unchanged", "jos\u00E9@example.com", "jos\u00E9@example.com"],
    ["only SQL-set edge whitespace", " \t\r\n\u00A0 ", ""],
    ["em spaces", "\u2003User@Example.COM\u2003", "user@example.com"],
    ["Turkish capital dotted I", "İ@Example.COM", "i\u0307@example.com"],
    ["Greek final sigma", "ΟΣ@Example.COM", "ος@example.com"],
    ["composable only in lowercase", "T\u0308om@Example.COM", "\u1E97om@example.com"],
    ["precomposed lowercase", "\u1E97om@example.com", "\u1E97om@example.com"],
  ] as const)("normalizes %s consistently", (_label, input, expected) => {
    const normalized = normalizeEmail(input);
    expect(normalized).toBe(expected);
    expect(normalized).toBe(normalized.normalize("NFC"));
    expect(normalizeEmail(normalized)).toBe(normalized);
  });

  it("normalizes raw email arguments and compares stored emails directly", async () => {
    const queries: CompiledQuery[] = [];
    const db = createRecordingDb(queries);
    try {
      await findEmailIdentity(db, "\t\u00A0Jose\u0301@Example.COM\r\n");
      expect(queries).toHaveLength(2);
      expect(queries[0]?.sql).toContain('"auth_user"."email" = $1');
      expect(queries[0]?.sql).not.toMatch(/lower\(|regexp_replace\(|normalize\(/i);
      expect(queries[1]?.sql).toContain('"person"."email" = $1');
      expect(queries[1]?.sql).not.toMatch(/lower\(|regexp_replace\(|normalize\(/i);
      for (const query of queries) {
        expect(query.parameters[0]).toBe("jos\u00E9@example.com");
      }

      queries.length = 0;
      const empty = await findEmailIdentity(db, " \t\n\r\u00A0 ");
      expect(empty).toEqual({ user: undefined, person: undefined });
      expect(queries).toHaveLength(0);
    } finally {
      await db.destroy();
    }
  });
});
