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
  type Transaction,
} from "kysely";
import { resolvePersonForNewAuthUser } from "../../src/auth";
import { syncPersonProfiles } from "../../src/people/sync";

const clock = { now: () => new Date("2026-12-07T12:00:00.000Z") };

function createMockDb(
  handler: (compiledQuery: CompiledQuery) => QueryResult<unknown>,
): Kysely<DB> {
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      return handler(compiledQuery) as QueryResult<R>;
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

describe("sign-in person profile sync (core unit tests)", () => {
  it("composes full_name by nameFormat when creating a new person at first sign-in", async () => {
    const queries: CompiledQuery[] = [];
    const db = createMockDb((q) => {
      queries.push(q);
      if (q.sql.startsWith('insert into "person"')) {
        return { rows: [{ id: "42" }] };
      }
      return { rows: [] };
    });

    try {
      const personId = await resolvePersonForNewAuthUser(db, {
        email: "anna.ivanova@example.com",
        emailVerified: true,
        name: "Anna Ivanova",
        ...({
          givenName: "Anna",
          familyName: "Ivanova",
          nameFormat: "lastFirst",
        } as Record<string, unknown>),
        preferredUsername: "a.ivanova",
      });

      expect(personId).toBe("42");
      const insert = queries.find((q) => q.sql.startsWith('insert into "person"'));
      expect(insert).toBeDefined();
      expect(insert?.parameters).toContain("Ivanova Anna");
    } finally {
      await db.destroy();
    }
  });

  it("records custom audit source oidc_sign_in and skips merged people in syncPersonProfiles", async () => {
    const queries: CompiledQuery[] = [];
    const db = createMockDb((q) => {
      queries.push(q);
      if (q.sql.includes('from "person"') && q.sql.includes("for no key update")) {
        return {
          rows: [
            {
              id: "10",
              login: "anna",
              email: null,
              full_name: "Old Name",
              title: null,
              team: null,
              status: "active",
              merged_into: null,
            },
            {
              id: "11",
              login: "merged.dup",
              email: null,
              full_name: "Merged Dup",
              title: null,
              team: null,
              status: "active",
              merged_into: "10",
            },
          ],
        };
      }
      if (q.sql.startsWith('insert into "audit_event"')) {
        return {
          rows: [
            {
              id: "1",
              occurred_at: clock.now(),
              actor_kind: "system",
              actor_id: null,
              actor_login: "system",
              action: "person.updated",
              object_type: "person",
              object_id: "10",
              correlation_id: "00000000-0000-4000-8000-000000000001",
              details: {},
            },
          ],
        };
      }
      return { rows: [] };
    });

    try {
      const result = await syncPersonProfiles(
        db as unknown as Transaction<DB>,
        [
          {
            personId: "10",
            systemCode: "keycloak",
            accountExternalId: "kc-10",
            profile: {
              email: "anna@example.com",
              fullName: "Ivanova Anna",
              title: null,
              team: null,
            },
          },
          {
            personId: "11",
            systemCode: "keycloak",
            accountExternalId: "kc-11",
            profile: {
              email: "merged@example.com",
              fullName: "Should Not Update",
              title: null,
              team: null,
            },
          },
        ],
        {
          clock,
          correlationId: "00000000-0000-4000-8000-000000000001",
          ...({ source: "oidc_sign_in" } as Record<string, unknown>),
        },
      );

      expect(result).toEqual({ updated: 1, emailConflicts: 0 });
      const auditInsert = queries.find((q) => q.sql.startsWith('insert into "audit_event"'));
      expect(auditInsert).toBeDefined();
      const detailsParam = auditInsert?.parameters.find(
        (p): p is string => typeof p === "string" && p.includes('"source"'),
      );
      expect(detailsParam).toBeDefined();
      const details = JSON.parse(detailsParam ?? "{}") as Record<string, unknown>;
      expect(details.source).toBe("oidc_sign_in");
    } finally {
      await db.destroy();
    }
  });
});
