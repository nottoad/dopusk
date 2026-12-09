import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { AUDIT_ACTION } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  listPersonSignInMethods,
  listSignInMethods,
  type SignInProviderInfo,
  type UserActor,
  unlinkPersonSignInMethod,
  unlinkSignInMethod,
} from "../../src/index";

const clock = new ManualClock("2026-12-09T12:00:00.000Z");
const github: SignInProviderInfo = { id: "github", name: "GitHub", type: "github" };
const keycloak: SignInProviderInfo = { id: "keycloak", name: "Keycloak", type: "oidc" };
// Absent from the configured providers: its method cannot sign in any more.
const REMOVED_PROVIDER = "legacy-idp";
const LAST_METHOD = { code: "conflict", details: { reason: "last_sign_in_method" } };

describe("last sign-in method rule", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;

  async function seedUser(login: string, providerIds: string[], role: "user" | "admin" = "user") {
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
    for (const [index, providerId] of providerIds.entries()) {
      await db
        .insertInto("auth_account")
        .values({
          id: `aa-${login}-${providerId}`,
          user_id: userId,
          provider_id: providerId,
          account_id: `${providerId}-${login}`,
          created_at: new Date(Date.UTC(2026, 9, 1 + index)),
        })
        .execute();
    }
    const personId = Number(person.id);
    const actor: UserActor = { kind: "user", userId, personId, login, role, locale: "en" };
    return {
      personId,
      userId,
      actor,
      methodId: (providerId: string) => `aa-${login}-${providerId}`,
    };
  }

  const storedMethods = async (userId: string) =>
    (await db.selectFrom("auth_account").select("id").where("user_id", "=", userId).execute())
      .map((row) => row.id)
      .sort();

  const unlinkEvents = (userId: string) =>
    db
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", AUDIT_ACTION.AUTH_ACCOUNT_UNLINKED)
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

  it("keeps the last method of a configured provider and unlinks the method of a removed one", async () => {
    const user = await seedUser("unlink.mixed", [REMOVED_PROVIDER, "github"]);
    const providers = [github];

    await expect(
      unlinkSignInMethod(db, user.actor, { accountId: user.methodId("github"), providers, clock }),
    ).rejects.toMatchObject(LAST_METHOD);
    expect(await storedMethods(user.userId)).toEqual([
      user.methodId("github"),
      user.methodId(REMOVED_PROVIDER),
    ]);
    expect(await unlinkEvents(user.userId)).toEqual([]);

    expect((await listSignInMethods(db, user.userId, providers)).items).toMatchObject([
      { id: user.methodId(REMOVED_PROVIDER), canUnlink: true },
      { id: user.methodId("github"), canUnlink: false },
    ]);

    expect(
      await unlinkSignInMethod(db, user.actor, {
        accountId: user.methodId(REMOVED_PROVIDER),
        providers,
        clock,
      }),
    ).toEqual({ id: user.methodId(REMOVED_PROVIDER), unlinked: true });
    expect(await storedMethods(user.userId)).toEqual([user.methodId("github")]);
    expect(await unlinkEvents(user.userId)).toHaveLength(1);
  }, 60_000);

  it("unlinks one of two methods of configured providers", async () => {
    const user = await seedUser("unlink.pair", ["keycloak", "github"]);
    const providers = [keycloak, github];

    const before = (await listSignInMethods(db, user.userId, providers)).items;
    expect(before.map((item) => item.canUnlink)).toEqual([true, true]);

    expect(
      await unlinkSignInMethod(db, user.actor, {
        accountId: user.methodId("keycloak"),
        providers,
        clock,
      }),
    ).toEqual({ id: user.methodId("keycloak"), unlinked: true });
    expect((await listSignInMethods(db, user.userId, providers)).items).toMatchObject([
      { id: user.methodId("github"), canUnlink: false },
    ]);
  }, 60_000);

  it("applies the same rule when an administrator unlinks", async () => {
    const admin = await seedUser("unlink.admin", ["keycloak"], "admin");
    const user = await seedUser("unlink.admin.person", [REMOVED_PROVIDER, "github"]);
    const providers = [github];

    expect(
      (await listPersonSignInMethods(db, admin.actor, user.personId, providers)).items,
    ).toMatchObject([
      { id: user.methodId(REMOVED_PROVIDER), canUnlink: true },
      { id: user.methodId("github"), canUnlink: false },
    ]);

    await expect(
      unlinkPersonSignInMethod(db, admin.actor, user.personId, user.methodId("github"), {
        providers,
        clock,
      }),
    ).rejects.toMatchObject(LAST_METHOD);
    expect(await storedMethods(user.userId)).toEqual([
      user.methodId("github"),
      user.methodId(REMOVED_PROVIDER),
    ]);

    expect(
      await unlinkPersonSignInMethod(
        db,
        admin.actor,
        user.personId,
        user.methodId(REMOVED_PROVIDER),
        { providers, clock },
      ),
    ).toEqual({ id: user.methodId(REMOVED_PROVIDER), unlinked: true });
    expect(await storedMethods(user.userId)).toEqual([user.methodId("github")]);
  }, 60_000);

  it("keeps a method of a removed provider while it is the only one", async () => {
    const user = await seedUser("unlink.stranded", [REMOVED_PROVIDER]);
    const providers = [github];

    expect((await listSignInMethods(db, user.userId, providers)).items).toMatchObject([
      { id: user.methodId(REMOVED_PROVIDER), canUnlink: false },
    ]);

    await expect(
      unlinkSignInMethod(db, user.actor, {
        accountId: user.methodId(REMOVED_PROVIDER),
        providers,
        clock,
      }),
    ).rejects.toMatchObject(LAST_METHOD);
    expect(await storedMethods(user.userId)).toEqual([user.methodId(REMOVED_PROVIDER)]);
  }, 60_000);
});
