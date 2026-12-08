import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  ADMIN_LOGIN_LINK_DEFAULT_TTL_MINUTES,
  type AppError,
  AUDIT_ACTION,
  digestAdminLoginToken,
  issueAdminLoginLink,
  redeemAdminLoginLink,
} from "../../src/index";

const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

describe("one-time admin login links", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let clock: ManualClock;

  async function seedAccount(input: {
    login: string;
    role: "admin" | "user";
    status?: "active" | "pending" | "disabled";
    banned?: boolean;
    banExpires?: Date | null;
    mergedInto?: string | null;
  }) {
    const email = `${input.login}@example.com`;
    const person = await db
      .insertInto("person")
      .values({
        login: input.login,
        full_name: input.login,
        email: input.mergedInto ? null : email,
        kind: "employee",
        status: input.status ?? "active",
        disabled_at: input.status === "disabled" ? clock.now() : null,
        merged_into: input.mergedInto ?? null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const userId = `u-${input.login}`;
    await db
      .insertInto("auth_user")
      .values({
        id: userId,
        name: input.login,
        email,
        email_verified: true,
        role: input.role,
        banned: input.banned ?? false,
        ban_expires: input.banExpires ?? null,
        person_id: person.id,
        locale: "en",
      })
      .execute();

    return { personId: person.id, userId, email, login: input.login };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  beforeEach(() => {
    clock = new ManualClock("2026-12-08T10:00:00.000Z");
  });

  it("issues hashed single-use token only for active non-banned admins and fails closed otherwise", async () => {
    const admin = await seedAccount({ login: "ll.admin", role: "admin" });
    const regular = await seedAccount({ login: "ll.user", role: "user" });
    const bannedAdmin = await seedAccount({
      login: "ll.banned",
      role: "admin",
      banned: true,
    });
    const disabledAdmin = await seedAccount({
      login: "ll.disabled",
      role: "admin",
      status: "disabled",
    });
    const mergedAdmin = await seedAccount({
      login: "ll.merged",
      role: "admin",
      status: "disabled",
      mergedInto: admin.personId,
    });

    // Rejects non-admin, banned, disabled, merged, unknown, and invalid TTL
    await expect(issueAdminLoginLink(db, { target: regular.email, clock })).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "admin_required" },
    });

    await expect(
      issueAdminLoginLink(db, { target: bannedAdmin.login, clock }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "sign_in_blocked" },
    });

    await expect(
      issueAdminLoginLink(db, { target: disabledAdmin.email, clock }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "person_disabled" },
    });

    await expect(
      issueAdminLoginLink(db, { target: mergedAdmin.login, clock }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "person_disabled" },
    });

    await expect(
      issueAdminLoginLink(db, { target: "nobody@example.com", clock }),
    ).rejects.toMatchObject({
      code: "not_found",
    });

    await expect(
      issueAdminLoginLink(db, { target: admin.email, ttlMinutes: 0, clock }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      issueAdminLoginLink(db, { target: admin.email, ttlMinutes: 61, clock }),
    ).rejects.toMatchObject({ code: "validation" });

    // Succeeds by email and stores ONLY SHA-256 digest in DB
    const issued = await issueAdminLoginLink(db, {
      target: admin.email,
      clock,
    });
    expect(issued.userId).toBe(admin.userId);
    expect(issued.login).toBe(admin.login);
    expect(issued.ttlMinutes).toBe(ADMIN_LOGIN_LINK_DEFAULT_TTL_MINUTES);
    expect(issued.token).toMatch(/^dpsk_ll_[A-Za-z0-9_-]{43}$/);

    const expectedHash = await digestAdminLoginToken(issued.token);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);

    const row = await db
      .selectFrom("admin_login_token")
      .selectAll()
      .where("id", "=", issued.id)
      .executeTakeFirstOrThrow();
    expect(row.token_hash).toBe(expectedHash ?? "");
    expect(row.token_hash).not.toBe(issued.token);
    expect(row.used_at).toBeNull();
    expect(row.expires_at.getTime()).toBe(
      clock.now().getTime() + ADMIN_LOGIN_LINK_DEFAULT_TTL_MINUTES * 60_000,
    );

    // Audit records issuance without leaking the plaintext token
    const issueAudits = await db
      .selectFrom("audit_event")
      .select(["action", "actor_kind", "object_type", "details"])
      .where("action", "in", [
        AUDIT_ACTION.ADMIN_LOGIN_LINK_ISSUED,
        AUDIT_ACTION.CLI_COMMAND_EXECUTED,
      ])
      .execute();
    const issuedEvent = issueAudits.find(
      (e) =>
        e.action === AUDIT_ACTION.ADMIN_LOGIN_LINK_ISSUED &&
        (e.details as { linkId?: string }).linkId === issued.id,
    );
    expect(issuedEvent).toBeDefined();
    expect(JSON.stringify(issueAudits)).not.toContain(issued.token);
  });

  it("enforces single-use, invalidates prior links on reissue, and serializes concurrent redemptions", async () => {
    const admin = await seedAccount({ login: "ll.single", role: "admin" });

    const first = await issueAdminLoginLink(db, { target: admin.login, ttlMinutes: 15, clock });
    const second = await issueAdminLoginLink(db, { target: admin.email, ttlMinutes: 15, clock });

    // Prior unused link was revoked when the new link was issued
    await expect(
      redeemAdminLoginLink(db, {
        token: first.token,
        sessionLifetimeMs: SESSION_LIFETIME_MS,
        clock,
      }),
    ).rejects.toMatchObject({
      code: "unauthenticated",
      details: { reason: "login_link_invalid" },
    });

    // Two concurrent redemptions of the same token: exactly one succeeds
    const results = await Promise.allSettled([
      redeemAdminLoginLink(db, {
        token: second.token,
        sessionLifetimeMs: SESSION_LIFETIME_MS,
        ipAddress: "198.51.100.10",
        userAgent: "TestBrowser/1.0",
        clock,
      }),
      redeemAdminLoginLink(db, {
        token: second.token,
        sessionLifetimeMs: SESSION_LIFETIME_MS,
        ipAddress: "198.51.100.11",
        userAgent: "TestBrowser/1.0",
        clock,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = fulfilled[0]?.value;
    expect(winner?.userId).toBe(admin.userId);
    expect(winner?.sessionToken.length).toBeGreaterThanOrEqual(32);

    const loserError = rejected[0]?.reason as AppError;
    expect(loserError).toMatchObject({
      code: "unauthenticated",
      details: { reason: "login_link_invalid" },
    });

    // Subsequent redemption also fails
    await expect(
      redeemAdminLoginLink(db, {
        token: second.token,
        sessionLifetimeMs: SESSION_LIFETIME_MS,
        clock,
      }),
    ).rejects.toMatchObject({
      code: "unauthenticated",
      details: { reason: "login_link_invalid" },
    });

    // Session exists in auth_session
    const sessions = await db
      .selectFrom("auth_session")
      .selectAll()
      .where("user_id", "=", admin.userId)
      .execute();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.token).toBe(winner?.sessionToken);

    // Audits record used + sign_in + failed without leaking token or session token
    const allAudits = await db
      .selectFrom("audit_event")
      .select(["action", "actor_kind", "actor_login", "details"])
      .where("action", "in", [
        AUDIT_ACTION.ADMIN_LOGIN_LINK_USED,
        AUDIT_ACTION.ADMIN_LOGIN_LINK_FAILED,
        AUDIT_ACTION.ADMIN_SIGNED_IN,
      ])
      .execute();
    const serialized = JSON.stringify(allAudits);
    expect(serialized).not.toContain(second.token);
    expect(serialized).not.toContain(winner?.sessionToken ?? "non-empty");
    expect(
      allAudits.some(
        (e) =>
          e.action === AUDIT_ACTION.ADMIN_LOGIN_LINK_USED &&
          e.actor_kind === "user" &&
          e.actor_login === admin.login &&
          (e.details as { linkId?: string }).linkId === second.id,
      ),
    ).toBe(true);
    expect(
      allAudits.some(
        (e) =>
          e.action === AUDIT_ACTION.ADMIN_LOGIN_LINK_FAILED &&
          (e.details as { linkId?: string; failure?: string }).linkId === second.id &&
          (e.details as { failure?: string }).failure === "already_used",
      ),
    ).toBe(true);
  });

  it("rejects expired links via Clock and fails closed when admin is demoted, banned, or disabled after issue", async () => {
    const admin = await seedAccount({ login: "ll.lifecycle", role: "admin" });

    // Expiry check
    const expiring = await issueAdminLoginLink(db, {
      target: admin.email,
      ttlMinutes: 5,
      clock,
    });
    clock.advanceBy(5 * 60_000);
    await expect(
      redeemAdminLoginLink(db, {
        token: expiring.token,
        sessionLifetimeMs: SESSION_LIFETIME_MS,
        clock,
      }),
    ).rejects.toMatchObject({
      code: "unauthenticated",
      details: { reason: "login_link_invalid" },
    });

    // Demoted between issue and redeem
    const demoteLink = await issueAdminLoginLink(db, { target: admin.email, clock });
    await db
      .updateTable("auth_user")
      .set({ role: "user" })
      .where("id", "=", admin.userId)
      .execute();
    await expect(
      redeemAdminLoginLink(db, {
        token: demoteLink.token,
        sessionLifetimeMs: SESSION_LIFETIME_MS,
        clock,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "admin_required" },
    });

    // Restore admin, then ban between issue and redeem
    await db
      .updateTable("auth_user")
      .set({ role: "admin" })
      .where("id", "=", admin.userId)
      .execute();
    const banLink = await issueAdminLoginLink(db, { target: admin.email, clock });
    await db
      .updateTable("auth_user")
      .set({ banned: true, ban_reason: "Incident" })
      .where("id", "=", admin.userId)
      .execute();
    await expect(
      redeemAdminLoginLink(db, {
        token: banLink.token,
        sessionLifetimeMs: SESSION_LIFETIME_MS,
        clock,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "sign_in_blocked" },
    });

    // Unban, then disable person between issue and redeem
    await db
      .updateTable("auth_user")
      .set({ banned: false, ban_reason: null })
      .where("id", "=", admin.userId)
      .execute();
    const disableLink = await issueAdminLoginLink(db, { target: admin.email, clock });
    await db
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", admin.personId)
      .execute();
    await expect(
      redeemAdminLoginLink(db, {
        token: disableLink.token,
        sessionLifetimeMs: SESSION_LIFETIME_MS,
        clock,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "person_disabled" },
    });

    // No session was created for any failed attempt
    const sessions = await db
      .selectFrom("auth_session")
      .select("id")
      .where("user_id", "=", admin.userId)
      .execute();
    expect(sessions).toHaveLength(0);
  });

  it("avoids deadlocks during concurrent issueAdminLoginLink and redeemAdminLoginLink and tolerates minor clock skew", async () => {
    const admin = await seedAccount({ login: "ll.race", role: "admin" });

    // Minor backward clock skew between CLI issuer and API redeemer must still satisfy used_at >= created_at.
    const skewedIssued = await issueAdminLoginLink(db, {
      target: admin.email,
      ttlMinutes: 10,
      clock,
    });
    const skewedClock = new ManualClock(new Date(clock.now().getTime() - 5_000).toISOString());
    const skewedRedeemed = await redeemAdminLoginLink(db, {
      token: skewedIssued.token,
      sessionLifetimeMs: SESSION_LIFETIME_MS,
      ipAddress: "....",
      clock: skewedClock,
    });
    const skewedRow = await db
      .selectFrom("admin_login_token")
      .select(["created_at", "used_at"])
      .where("id", "=", skewedIssued.id)
      .executeTakeFirstOrThrow();
    expect(skewedRow.used_at).not.toBeNull();
    expect(skewedRow.used_at?.getTime()).toBeGreaterThanOrEqual(skewedRow.created_at.getTime());

    // Invalid IP strings must never be stored in auth_session.ip_address.
    const skewedSession = await db
      .selectFrom("auth_session")
      .select("ip_address")
      .where("id", "=", skewedRedeemed.sessionId)
      .executeTakeFirstOrThrow();
    expect(skewedSession.ip_address).toBeNull();

    // Concurrent issue + redeem on the same admin must never deadlock (0 PostgreSQL 40P01 errors)
    // and must maintain exact single-use / revocation semantics.
    let currentLink = await issueAdminLoginLink(db, { target: admin.email, clock });
    for (let round = 0; round < 15; round += 1) {
      const [redeemResult, issueResult] = await Promise.allSettled([
        redeemAdminLoginLink(db, {
          token: currentLink.token,
          sessionLifetimeMs: SESSION_LIFETIME_MS,
          ipAddress: "203.0.113.20",
          clock,
        }),
        issueAdminLoginLink(db, {
          target: admin.email,
          clock,
        }),
      ]);

      expect(issueResult.status).toBe("fulfilled");
      if (issueResult.status !== "fulfilled") {
        throw issueResult.reason;
      }

      if (redeemResult.status === "rejected") {
        expect(redeemResult.reason).toMatchObject({
          code: "unauthenticated",
          details: { reason: "login_link_invalid" },
        });
      } else {
        expect(redeemResult.value.linkId).toBe(currentLink.id);
      }

      // Either way, the old token is now permanently spent/revoked.
      await expect(
        redeemAdminLoginLink(db, {
          token: currentLink.token,
          sessionLifetimeMs: SESSION_LIFETIME_MS,
          clock,
        }),
      ).rejects.toMatchObject({
        code: "unauthenticated",
        details: { reason: "login_link_invalid" },
      });

      currentLink = issueResult.value;
    }

    // The final reissued link remains usable.
    const finalRedeemed = await redeemAdminLoginLink(db, {
      token: currentLink.token,
      sessionLifetimeMs: SESSION_LIFETIME_MS,
      clock,
    });
    expect(finalRedeemed.linkId).toBe(currentLink.id);
  });
});
