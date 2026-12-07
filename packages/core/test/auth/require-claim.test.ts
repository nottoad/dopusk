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
import { evaluateOidcSignIn } from "../../src/auth";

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

const clock = { now: () => new Date("2026-06-01T10:00:00.000Z") };

describe("OIDC required ID-token claim evaluation", () => {
  it("refuses create-user, sign-in, and link-account before touching the database when the required claim does not match", async () => {
    const queries: CompiledQuery[] = [];
    const db = createRecordingDb(queries);
    const requiredClaim = { claim: "groups_direct", anyOf: ["platform/dopusk", "platform/ops"] };

    try {
      for (const action of ["create-user", "sign-in", "link-account"] as const) {
        queries.length = 0;
        const decision = await evaluateOidcSignIn(db, {
          action,
          providerId: "gitlab",
          userId: action === "create-user" ? undefined : "existing-user",
          sub: "sub-1",
          email: "alice@example.com",
          emailVerified: true,
          clock,
          requiredClaim,
          idTokenClaims: { sub: "sub-1", groups_direct: ["other/team"] },
        });
        expect(decision).toEqual({ allowed: false, reason: "membership_required" });
        expect(queries).toHaveLength(0);
      }

      const failingPayloads: Array<Record<string, unknown> | null | undefined> = [
        undefined,
        null,
        { sub: "sub-1" },
        { sub: "sub-1", groups_direct: "platform/dopusk platform/ops" },
        { sub: "sub-1", groups_direct: "PLATFORM/DOPUSK" },
        { sub: "sub-1", groups_direct: [] },
        { sub: "sub-1", groups_direct: [123, true, null] },
        { sub: "sub-1", groups_direct: { name: "platform/dopusk" } },
        { sub: "sub-1", groups_direct: true },
        { sub: "sub-1", groups_direct: 42 },
      ];

      for (const idTokenClaims of failingPayloads) {
        queries.length = 0;
        const decision = await evaluateOidcSignIn(db, {
          action: "create-user",
          providerId: "gitlab",
          sub: "sub-1",
          email: "alice@example.com",
          emailVerified: true,
          clock,
          requiredClaim,
          idTokenClaims,
        });
        expect(decision).toEqual({ allowed: false, reason: "membership_required" });
        expect(queries).toHaveLength(0);
      }

      // Inherited properties from the prototype chain must never satisfy a claim check.
      const inheritedStringClaims = Object.create({
        groups_direct: "platform/dopusk",
      }) as Record<string, unknown>;
      const inheritedArrayClaims = Object.create({
        groups_direct: ["platform/dopusk"],
      }) as Record<string, unknown>;
      for (const inheritedClaims of [inheritedStringClaims, inheritedArrayClaims]) {
        queries.length = 0;
        const decision = await evaluateOidcSignIn(db, {
          action: "create-user",
          providerId: "gitlab",
          sub: "sub-1",
          email: "alice@example.com",
          emailVerified: true,
          clock,
          requiredClaim,
          idTokenClaims: inheritedClaims,
        });
        expect(decision).toEqual({ allowed: false, reason: "membership_required" });
        expect(queries).toHaveLength(0);
      }

      for (const protoClaim of ["toString", "constructor", "__proto__"]) {
        queries.length = 0;
        const decision = await evaluateOidcSignIn(db, {
          action: "create-user",
          providerId: "gitlab",
          sub: "sub-1",
          email: "alice@example.com",
          emailVerified: true,
          clock,
          requiredClaim: { claim: protoClaim, anyOf: ["[object Object]", "function"] },
          idTokenClaims: { sub: "sub-1" },
        });
        expect(decision).toEqual({ allowed: false, reason: "membership_required" });
        expect(queries).toHaveLength(0);
      }
    } finally {
      await db.destroy();
    }
  });

  it("proceeds past the claim check when the claim matches as a string or an array entry", async () => {
    const queries: CompiledQuery[] = [];
    const db = createRecordingDb(queries);
    const requiredClaim = { claim: "groups_direct", anyOf: ["platform/dopusk", "platform/ops"] };

    try {
      for (const idTokenClaims of [
        { sub: "sub-1", groups_direct: "platform/dopusk" },
        { sub: "sub-1", groups_direct: ["other/team", "platform/ops"] },
      ]) {
        queries.length = 0;
        const decision = await evaluateOidcSignIn(db, {
          action: "sign-in",
          providerId: "gitlab",
          userId: "u-1",
          sub: "sub-1",
          email: "alice@example.com",
          emailVerified: true,
          clock,
          requiredClaim,
          idTokenClaims,
        });
        expect(decision).toEqual({ allowed: false, reason: "sign_in_blocked" });
        expect(queries.length).toBeGreaterThan(0);
      }
    } finally {
      await db.destroy();
    }
  });
});
