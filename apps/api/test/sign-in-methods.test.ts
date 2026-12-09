import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { errorEnvelopeSchema } from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-sign-in-methods-session-secret-32",
  DOPUSK_OIDC_CLIENT_SECRET: "api-sign-in-methods-oidc-secret",
  DOPUSK_GITHUB_OAUTH_SECRET: "api-sign-in-methods-github-secret",
};

const TEST_YAML = `
env: test
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
    - id: github
      name: GitHub
      type: github
      clientId: dopusk-github-test-client
      clientSecretEnv: DOPUSK_GITHUB_OAUTH_SECRET
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_SIGN_IN_METHODS_SECRET
    reconcileCeiling: observe
`;

interface SeededMethod {
  id: string;
  providerId: string;
  accountId: string;
  createdAt?: Date;
}

interface SeededUser {
  login: string;
  personId: number;
  userId: string;
  methods: SeededMethod[];
  actor: Actor;
}

describe("sign-in methods", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  const clock = new ManualClock("2026-11-27T12:00:00.000Z");

  function makeTestConfig(): AppConfig {
    return loadConfig(TEST_ENV, { profile: "api", warn: () => {}, yaml: TEST_YAML });
  }

  function appFor(actors: Record<string, Actor>) {
    return createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db,
      clock,
      resolveActor: async (request) => {
        const key = request.headers.get("x-test-actor");
        return key ? (actors[key] ?? null) : null;
      },
    });
  }

  async function seedUser(
    login: string,
    methods: SeededMethod[],
    role: "user" | "admin" = "user",
  ): Promise<SeededUser> {
    const person = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: `${login}@example.com`,
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const userId = `au-${login}`;
    await db
      .insertInto("auth_user")
      .values({
        id: userId,
        name: login,
        email: `${login}@example.com`,
        email_verified: true,
        role,
        person_id: person.id,
        locale: "en",
      })
      .execute();
    for (const method of methods) {
      await db
        .insertInto("auth_account")
        .values({
          id: method.id,
          user_id: userId,
          provider_id: method.providerId,
          account_id: method.accountId,
          ...(method.createdAt ? { created_at: method.createdAt } : {}),
        })
        .execute();
    }
    return {
      login,
      personId: Number(person.id),
      userId,
      methods,
      actor: { kind: "user", userId, personId: Number(person.id), login, role, locale: "en" },
    };
  }

  const twoMethods = (login: string, role: "user" | "admin" = "user") =>
    seedUser(
      login,
      [
        {
          id: `aa-${login}-keycloak`,
          providerId: "keycloak",
          accountId: `kc-${login}`,
          createdAt: new Date("2026-10-01T10:00:00.000Z"),
        },
        {
          id: `aa-${login}-github`,
          providerId: "github",
          accountId: `gh-${login}`,
          createdAt: new Date("2026-10-02T10:00:00.000Z"),
        },
      ],
      role,
    );

  const call = (
    pathAndMethod: [path: string, method: string],
    actorKey?: string,
    actors: Record<string, Actor> = {},
  ) => {
    const [path, method] = pathAndMethod;
    return appFor(actors).handle(
      new Request(`http://localhost${path}`, {
        method,
        ...(actorKey ? { headers: { "x-test-actor": actorKey } } : {}),
      }),
    );
  };

  const list = (actorKey: string, actors: Record<string, Actor> = {}) =>
    call(["/api/me/sign-in-methods", "GET"], actorKey, actors);

  const unlink = (id: string, actorKey: string, actors: Record<string, Actor> = {}) =>
    call([`/api/me/sign-in-methods/${id}`, "DELETE"], actorKey, actors);

  const adminList = (personId: number, actorKey: string, actors: Record<string, Actor> = {}) =>
    call([`/api/people/${personId}/sign-in-methods`, "GET"], actorKey, actors);

  const adminUnlink = (
    personId: number,
    accountId: string,
    actorKey: string,
    actors: Record<string, Actor> = {},
  ) => call([`/api/people/${personId}/sign-in-methods/${accountId}`, "DELETE"], actorKey, actors);

  const storedMethods = (userId: string) =>
    db
      .selectFrom("auth_account")
      .select(["id", "provider_id", "account_id"])
      .where("user_id", "=", userId)
      .orderBy("id")
      .execute();

  const unlinkEvents = (userId: string) =>
    db
      .selectFrom("audit_event")
      .select(["actor_kind", "actor_id", "actor_login", "action", "object_type", "details"])
      .where("action", "=", "auth_account.unlinked")
      .where((eb) => eb(sql`details ->> 'userId'`, "=", userId))
      .execute();

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
  }, 120_000);

  beforeEach(async () => {
    for (const table of ["auth_account", "auth_user", "person"] as const) {
      await testDb.ownerDb.deleteFrom(table).execute();
    }
  });

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("lists only the methods of the caller, oldest first, with the configured names", async () => {
    const alice = await seedUser("alice.methods", [
      {
        id: "aa-alice-github",
        providerId: "github",
        accountId: "gh-alice",
        createdAt: new Date("2026-10-01T10:00:00.000Z"),
      },
      {
        id: "aa-alice-keycloak",
        providerId: "keycloak",
        accountId: "kc-alice",
        createdAt: new Date("2026-09-01T10:00:00.000Z"),
      },
      {
        id: "aa-alice-retired",
        providerId: "retired-idp",
        accountId: "old-alice",
        createdAt: new Date("2026-09-15T10:00:00.000Z"),
      },
    ]);
    const bob = await seedUser("bob.methods", [
      { id: "aa-bob-keycloak", providerId: "keycloak", accountId: "kc-bob" },
    ]);

    const anonymous = await list("", { alice: alice.actor });
    expect(anonymous.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await anonymous.json()).code).toBe("unauthenticated");

    const mine = await list("alice", { alice: alice.actor });
    expect(mine.status).toBe(200);
    expect(await mine.json()).toEqual({
      items: [
        {
          id: "aa-alice-keycloak",
          providerId: "keycloak",
          providerName: "Keycloak",
          type: "oidc",
          linkedAt: "2026-09-01T10:00:00.000Z",
          canUnlink: true,
        },
        {
          id: "aa-alice-retired",
          providerId: "retired-idp",
          providerName: "retired-idp",
          linkedAt: "2026-09-15T10:00:00.000Z",
          canUnlink: true,
        },
        {
          id: "aa-alice-github",
          providerId: "github",
          providerName: "GitHub",
          type: "github",
          linkedAt: "2026-10-01T10:00:00.000Z",
          canUnlink: true,
        },
      ],
    });

    const single = await list("bob", { bob: bob.actor });
    expect(await single.json()).toMatchObject({
      items: [{ id: "aa-bob-keycloak", canUnlink: false }],
    });
  }, 60_000);

  it("unlinks an own method with one audit event and answers 404 for a foreign or missing method", async () => {
    const alice = await twoMethods("alice.unlink");
    const bob = await seedUser("bob.unlink", [
      { id: "aa-bob-keycloak", providerId: "keycloak", accountId: "kc-bob" },
    ]);
    const actors = { alice: alice.actor };

    const res = await unlink("aa-alice.unlink-github", "alice", actors);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "aa-alice.unlink-github", unlinked: true });
    expect(await storedMethods(alice.userId)).toEqual([
      { id: "aa-alice.unlink-keycloak", provider_id: "keycloak", account_id: "kc-alice.unlink" },
    ]);
    expect(await unlinkEvents(alice.userId)).toEqual([
      {
        actor_kind: "user",
        actor_id: String(alice.personId),
        actor_login: "alice.unlink",
        action: "auth_account.unlinked",
        object_type: "auth_user",
        details: {
          userId: alice.userId,
          personId: alice.personId,
          userEmail: "alice.unlink@example.com",
          providerId: "github",
          accountId: "gh-alice.unlink",
          by: "self",
        },
      },
    ]);

    for (const foreign of ["aa-bob-keycloak", "aa-nobody"]) {
      const refused = await unlink(foreign, "alice", actors);
      expect(refused.status).toBe(404);
      expect(errorEnvelopeSchema.parse(await refused.json()).code).toBe("not_found");
    }
    expect(await storedMethods(bob.userId)).toHaveLength(1);
    expect(await unlinkEvents(bob.userId)).toEqual([]);
    expect(await unlinkEvents(alice.userId)).toHaveLength(1);
  }, 60_000);

  it("refuses to unlink the last sign-in method and leaves it and the audit log untouched", async () => {
    const bob = await seedUser("bob.last", [
      { id: "aa-bob-last", providerId: "keycloak", accountId: "kc-bob.last" },
    ]);

    const res = await unlink("aa-bob-last", "bob", { bob: bob.actor });
    expect(res.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await res.json())).toEqual({
      code: "conflict",
      message: expect.any(String),
      details: { reason: "last_sign_in_method" },
    });
    expect(await storedMethods(bob.userId)).toEqual([
      { id: "aa-bob-last", provider_id: "keycloak", account_id: "kc-bob.last" },
    ]);
    expect(await unlinkEvents(bob.userId)).toEqual([]);
  }, 60_000);

  it("keeps one method when two unlinks of the same user race", async () => {
    const carol = await twoMethods("carol.race");
    const app = appFor({ carol: carol.actor });
    const request = (id: string) =>
      app.handle(
        new Request(`http://localhost/api/me/sign-in-methods/${id}`, {
          method: "DELETE",
          headers: { "x-test-actor": "carol" },
        }),
      );

    // The method rows stay locked until both requests wait for a lock. A request without row
    // locks has counted two methods by then and deletes its own; a locked one counts only
    // after the other request has committed.
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = testDb.ownerDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom("auth_account")
        .select("id")
        .where("user_id", "=", carol.userId)
        .forUpdate()
        .execute();
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const pending = [request("aa-carol.race-keycloak"), request("aa-carol.race-github")];

    let waiting = 0;
    for (let attempt = 0; attempt < 250 && waiting < 2; attempt += 1) {
      await Bun.sleep(20);
      const row = await sql<{ count: number }>`
        select count(*)::int as count
        from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `.execute(testDb.ownerDb);
      waiting = Number(row.rows[0]?.count ?? 0);
    }
    release.resolve();
    await holder;
    expect(waiting).toBe(2);

    const responses = await Promise.all(pending);
    const byStatus = new Map(responses.map((res) => [res.status, res]));
    expect([...byStatus.keys()].sort()).toEqual([200, 409]);

    const winner = await byStatus.get(200)?.json();
    expect(winner?.unlinked).toBe(true);
    const loser = errorEnvelopeSchema.parse(await byStatus.get(409)?.json());
    expect(loser.details?.reason).toBe("last_sign_in_method");

    const remaining = await storedMethods(carol.userId);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).not.toBe(winner?.id);
    expect(await unlinkEvents(carol.userId)).toHaveLength(1);
  }, 60_000);

  it("lets only an admin list and unlink the methods of a person", async () => {
    const alice = await twoMethods("alice.admin");
    const bob = await seedUser("bob.admin", [
      { id: "aa-bob-admin", providerId: "keycloak", accountId: "kc-bob.admin" },
    ]);
    const admin = await twoMethods("root.admin", "admin");
    const noSignIn = await db
      .insertInto("person")
      .values({
        login: "nosignin.admin",
        full_name: "No Sign-in",
        email: "nosignin.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const actors = { alice: alice.actor, admin: admin.actor };

    for (const role of [undefined, "alice"]) {
      const deniedList = await adminList(alice.personId, role ?? "", actors);
      expect(deniedList.status).toBe(role ? 403 : 401);
      const deniedUnlink = await adminUnlink(
        alice.personId,
        "aa-alice.admin-github",
        role ?? "",
        actors,
      );
      expect(deniedUnlink.status).toBe(role ? 403 : 401);
    }

    const listed = await adminList(alice.personId, "admin", actors);
    expect(await listed.json()).toMatchObject({
      items: [{ id: "aa-alice.admin-keycloak" }, { id: "aa-alice.admin-github" }],
    });
    expect(await (await adminList(Number(noSignIn.id), "admin", actors)).json()).toEqual({
      items: [],
    });
    expect((await adminList(999_999, "admin", actors)).status).toBe(404);

    const unlinked = await adminUnlink(alice.personId, "aa-alice.admin-github", "admin", actors);
    expect(unlinked.status).toBe(200);
    expect(await unlinked.json()).toEqual({
      id: "aa-alice.admin-github",
      unlinked: true,
    });
    expect(await storedMethods(alice.userId)).toEqual([
      { id: "aa-alice.admin-keycloak", provider_id: "keycloak", account_id: "kc-alice.admin" },
    ]);
    expect(await unlinkEvents(alice.userId)).toMatchObject([
      { actor_kind: "user", actor_login: "root.admin", details: { by: "admin" } },
    ]);

    // The last method of a person stays, and a method of another person is not found under this one.
    const last = await adminUnlink(bob.personId, "aa-bob-admin", "admin", actors);
    expect(last.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await last.json()).details?.reason).toBe(
      "last_sign_in_method",
    );
    expect((await adminList(bob.personId, "admin", actors)).status).toBe(200);
    expect((await adminUnlink(alice.personId, "aa-bob-admin", "admin", actors)).status).toBe(404);
    expect(await storedMethods(bob.userId)).toHaveLength(1);
  }, 60_000);
});
