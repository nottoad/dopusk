import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { evaluateSignInMethodLink, type SignInMethodLinkParams } from "../../src/auth";

const clock = new ManualClock("2026-11-27T12:00:00.000Z");

describe("explicit sign-in method link decision", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;

  async function seedUser(
    login: string,
    accounts: Array<{ providerId: string; accountId: string }>,
    person: { status?: "active" | "disabled"; banned?: boolean } = {},
  ) {
    const created = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: `${login}@example.com`,
        kind: "employee",
        status: person.status ?? "active",
        ...(person.status === "disabled" ? { disabled_at: clock.now() } : {}),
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
        role: "user",
        banned: person.banned ?? false,
        person_id: created.id,
        locale: "en",
      })
      .execute();
    for (const [index, account] of accounts.entries()) {
      await db
        .insertInto("auth_account")
        .values({
          id: `aa-${login}-${index}`,
          user_id: userId,
          provider_id: account.providerId,
          account_id: account.accountId,
        })
        .execute();
    }
    return userId;
  }

  const evaluate = (params: Partial<Omit<SignInMethodLinkParams, "userId">> & { userId: string }) =>
    evaluateSignInMethodLink(db, {
      providerId: "github",
      accountId: "42",
      clock,
      ...params,
    });

  const accounts = () =>
    db
      .selectFrom("auth_account")
      .select(["user_id", "provider_id", "account_id"])
      .orderBy("id")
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

  it("allows a method that nobody holds, with or without a provider claim", async () => {
    const userId = await seedUser("link.free", [{ providerId: "keycloak", accountId: "kc-1" }]);
    const requiredClaim = { claim: "groups", anyOf: ["platform/ops"] };

    expect(await evaluate({ userId })).toEqual({ allowed: true });
    expect(
      await evaluate({
        userId,
        requiredClaim,
        idTokenClaims: { sub: "42", groups: ["platform/ops"] },
      }),
    ).toEqual({ allowed: true });
    expect(await accounts()).toHaveLength(1);
  }, 60_000);

  it("refuses a missing provider claim before reading the user", async () => {
    const userId = await seedUser("link.claim", [{ providerId: "keycloak", accountId: "kc-2" }]);
    const requiredClaim = { claim: "groups", anyOf: ["platform/ops"] };

    for (const idTokenClaims of [
      null,
      undefined,
      { sub: "42" },
      { sub: "42", groups: ["other/team"] },
    ]) {
      expect(await evaluate({ userId, requiredClaim, idTokenClaims })).toEqual({
        allowed: false,
        reason: "membership_required",
      });
    }
    // The claim is the gate of the provider only: the holder of the account still refuses.
    await seedUser("link.other", [{ providerId: "github", accountId: "42" }]);
    expect(
      await evaluate({ userId, requiredClaim, idTokenClaims: { groups: ["platform/ops"] } }),
    ).toEqual({ allowed: false, reason: "sign_in_method_in_use" });
  }, 60_000);

  it("refuses a blocked user, a disabled person and a user that does not exist", async () => {
    const blocked = await seedUser("link.blocked", [], { banned: true });
    const disabled = await seedUser("link.disabled", [], { status: "disabled" });

    expect(await evaluate({ userId: blocked })).toEqual({
      allowed: false,
      reason: "sign_in_blocked",
    });
    expect(await evaluate({ userId: disabled })).toEqual({
      allowed: false,
      reason: "person_disabled",
    });
    expect(await evaluate({ userId: "au-nobody" })).toEqual({
      allowed: false,
      reason: "sign_in_blocked",
    });
  }, 60_000);

  it("never moves a method between users and leaves the rows untouched", async () => {
    const alice = await seedUser("link.move.alice", [
      { providerId: "keycloak", accountId: "kc-a" },
    ]);
    await seedUser("link.move.bob", [{ providerId: "github", accountId: "42" }]);
    await seedUser("link.move.carol", [{ providerId: "github", accountId: "own" }]);
    const before = await accounts();

    // Another user holds the external account.
    expect(await evaluate({ userId: alice })).toEqual({
      allowed: false,
      reason: "sign_in_method_in_use",
    });
    // At the start the account is unknown: any account of the provider may still be linked.
    expect(await evaluate({ userId: alice, accountId: undefined })).toEqual({ allowed: true });
    expect(await evaluate({ userId: alice, accountId: "   " })).toEqual({ allowed: true });

    // A method of the same provider that the user already holds, whatever the account.
    const carol = "au-link.move.carol";
    expect(await evaluate({ userId: carol })).toEqual({
      allowed: false,
      reason: "sign_in_method_in_use",
    });
    expect(await evaluate({ userId: carol, accountId: undefined })).toEqual({
      allowed: false,
      reason: "sign_in_method_in_use",
    });

    expect(await accounts()).toEqual(before);
  }, 60_000);
});
