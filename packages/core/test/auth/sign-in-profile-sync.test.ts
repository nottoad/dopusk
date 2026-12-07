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
import {
  resolveOidcFullName,
  resolvePersonForNewAuthUser,
  syncSignInPersonProfile,
} from "../../src/auth";
import { PERSON_PROFILE_SIGN_IN_SYNC_SOURCE, syncPersonProfiles } from "../../src/people/sync";

const clock = { now: () => new Date("2026-12-07T12:00:00.000Z") };

function createMockDb(handler: (compiledQuery: CompiledQuery) => QueryResult<unknown>): Kysely<DB> {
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

describe("resolveOidcFullName", () => {
  it("composes given_name and family_name using nameFormat and collapses whitespace", () => {
    expect(
      resolveOidcFullName({
        givenName: "  Anna  Marie ",
        familyName: " Ivanova ",
        name: "Ignored Name",
      }),
    ).toBe("Ivanova Anna Marie");

    expect(
      resolveOidcFullName({
        givenName: "Anna",
        familyName: "Ivanova",
        name: "Ignored Name",
        nameFormat: "firstLast",
      }),
    ).toBe("Anna Ivanova");

    expect(resolveOidcFullName({ givenName: "Anna", familyName: "   " })).toBe("Anna");
    expect(resolveOidcFullName({ givenName: null, familyName: "Ivanova" })).toBe("Ivanova");
  });

  it("falls back to normalized name claim only when given_name and family_name are absent", () => {
    expect(resolveOidcFullName({ name: "  Boris   Volkov  " })).toBe("Boris Volkov");
    expect(resolveOidcFullName({ givenName: "", familyName: " ", name: "Boris" })).toBe("Boris");
    expect(resolveOidcFullName({ givenName: 123, familyName: {}, name: "   " })).toBeNull();
    expect(resolveOidcFullName({})).toBeNull();
  });
});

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
        givenName: "Anna",
        familyName: "Ivanova",
        nameFormat: "lastFirst",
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
      const result = await db.transaction().execute((trx) =>
        syncPersonProfiles(
          trx,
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
            source: PERSON_PROFILE_SIGN_IN_SYNC_SOURCE,
          },
        ),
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

  it("short-circuits without touching the database for non-identity providers, missing sub, or empty untrusted claims", async () => {
    const queries: CompiledQuery[] = [];
    const db = createMockDb((q) => {
      queries.push(q);
      return { rows: [] };
    });

    try {
      const cases = [
        // Secondary system !== identitySystem
        {
          personId: "1",
          identitySystem: "keycloak",
          providerSystem: "gitlab",
          sub: "sub-1",
          email: "a@example.com",
          emailVerified: true,
          givenName: "Anna",
          familyName: "Ivanova",
          clock,
        },
        // OIDC provider with no connector system
        {
          personId: "1",
          identitySystem: "keycloak",
          providerSystem: undefined,
          sub: "sub-1",
          email: "a@example.com",
          emailVerified: true,
          name: "Anna Ivanova",
          clock,
        },
        // Missing sub
        {
          personId: "1",
          identitySystem: "keycloak",
          providerSystem: "keycloak",
          sub: "   ",
          email: "a@example.com",
          emailVerified: true,
          name: "Anna Ivanova",
          clock,
        },
        // Unverified email and no name claims
        {
          personId: "1",
          identitySystem: "keycloak",
          providerSystem: "keycloak",
          sub: "sub-1",
          email: "a@example.com",
          emailVerified: false,
          clock,
        },
        // emailTrust: never and no name claims
        {
          personId: "1",
          identitySystem: "keycloak",
          providerSystem: "keycloak",
          sub: "sub-1",
          email: "a@example.com",
          emailVerified: true,
          emailTrust: "never" as const,
          clock,
        },
      ];

      for (const params of cases) {
        queries.length = 0;
        const result = await syncSignInPersonProfile(db, params);
        expect(result).toEqual({ updated: 0, emailConflicts: 0, authUserUpdated: false });
        expect(queries).toHaveLength(0);
      }
    } finally {
      await db.destroy();
    }
  });

  it("skips when person is disabled, merged, or lacks a matching linked identity external_account", async () => {
    for (const scenario of ["disabled", "merged", "unlinked"] as const) {
      const queries: CompiledQuery[] = [];
      const db = createMockDb((q) => {
        queries.push(q);
        if (q.sql.includes('from "person"') && q.sql.includes("for no key update")) {
          return {
            rows: [
              {
                id: "7",
                login: "dana",
                email: "dana@example.com",
                full_name: "Dana Old",
                title: null,
                team: null,
                status: scenario === "disabled" ? "disabled" : "active",
                merged_into: scenario === "merged" ? "1" : null,
              },
            ],
          };
        }
        if (q.sql.includes('from "external_account"')) {
          return { rows: scenario === "unlinked" ? [] : [{ id: "70" }] };
        }
        if (q.sql.includes('select "email", "full_name" from "person"')) {
          return { rows: [{ email: "dana@example.com", full_name: "Dana Old" }] };
        }
        if (q.sql.includes('from "auth_user"') && q.sql.includes("for no key update")) {
          return {
            rows: [
              {
                id: "u-7",
                email: "stale.dana@example.com",
                email_verified: false,
                name: "Dana Old",
              },
            ],
          };
        }
        return { rows: [] };
      });

      try {
        const result = await syncSignInPersonProfile(db, {
          personId: "7",
          userId: "u-7",
          identitySystem: "keycloak",
          providerSystem: "keycloak",
          sub: "kc-sub-7",
          email: "dana@example.com",
          emailVerified: true,
          givenName: "Dana",
          familyName: "New",
          clock,
        });
        expect(result).toEqual({ updated: 0, emailConflicts: 0, authUserUpdated: false });
        expect(queries.some((q) => q.sql.startsWith("update "))).toBe(false);
        expect(queries.some((q) => q.sql.startsWith('insert into "audit_event"'))).toBe(false);
      } finally {
        await db.destroy();
      }
    }
  });

  it("handles auth_user_email_key savepoint conflict without aborting sign-in or losing auth_user.name update", async () => {
    const queries: CompiledQuery[] = [];
    let authUserEmailAttempted = false;
    const db = createMockDb((q) => {
      queries.push(q);
      if (q.sql.includes('from "person"') && q.sql.includes("for no key update")) {
        return {
          rows: [
            {
              id: "9",
              login: "eve",
              email: "old.eve@example.com",
              full_name: "Eve Old",
              title: null,
              team: null,
              status: "active",
              merged_into: null,
            },
          ],
        };
      }
      if (q.sql.includes('from "external_account"')) {
        return { rows: [{ id: "100" }] };
      }
      if (q.sql.includes('select "email", "full_name" from "person"')) {
        return { rows: [{ email: "new.eve@example.com", full_name: "New Eve" }] };
      }
      if (q.sql.includes('from "auth_user"') && q.sql.includes("for no key update")) {
        return {
          rows: [
            {
              id: "u-9",
              email: "old.eve@example.com",
              email_verified: true,
              name: "Eve Old",
            },
          ],
        };
      }
      if (q.sql.startsWith('insert into "audit_event"')) {
        return {
          rows: [
            {
              id: "2",
              occurred_at: clock.now(),
              actor_kind: "system",
              actor_id: null,
              actor_login: "system",
              action: "person.updated",
              object_type: "person",
              object_id: "9",
              correlation_id: "00000000-0000-4000-8000-000000000002",
              details: {},
            },
          ],
        };
      }
      if (q.sql.startsWith('update "auth_user"') && q.sql.includes('"email" =')) {
        authUserEmailAttempted = true;
        throw Object.assign(new Error("duplicate key"), {
          code: "23505",
          constraint: "auth_user_email_key",
        });
      }
      return { rows: [] };
    });

    try {
      const result = await syncSignInPersonProfile(db, {
        personId: "9",
        userId: "u-9",
        identitySystem: "keycloak",
        providerSystem: "keycloak",
        sub: "kc-sub-9",
        email: "new.eve@example.com",
        emailVerified: true,
        givenName: "Eve",
        familyName: "New",
        clock,
        correlationId: "00000000-0000-4000-8000-000000000002",
      });

      expect(authUserEmailAttempted).toBe(true);
      expect(result).toEqual({ updated: 1, emailConflicts: 0, authUserUpdated: true });
      expect(
        queries.some((q) => q.sql.includes("ROLLBACK TO SAVEPOINT auth_user_profile_email")),
      ).toBe(true);
      const fallbackUpdate = queries.find(
        (q) => q.sql.startsWith('update "auth_user"') && !q.sql.includes('"email" ='),
      );
      expect(fallbackUpdate).toBeDefined();
      expect(fallbackUpdate?.parameters).toContain("New Eve");
    } finally {
      await db.destroy();
    }
  });
});
