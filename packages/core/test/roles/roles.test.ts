import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import {
  type Actor,
  AppError,
  banUser,
  bootstrapFirstAdmin,
  cliListUsers,
  cliReactivatePerson,
  cliSetUserRole,
  countActiveAdmins,
  createOutbox,
  evaluateOidcSignInWithBootstrap,
  grantAdminRole,
  listAdminUsers,
  listUserSessions,
  type OutboxService,
  revokeAdminRole,
  revokeUserSessions,
  unbanUser,
} from "../../src/index";

describe("core roles, bootstrap, and CLI operations", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-06-01T10:00:00.000Z");

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    boss = createApiBoss(testDb.url);
    await boss.start();
    outbox = createOutbox({ boss });
  }, 120_000);

  afterAll(async () => {
    await boss?.stop();
    await testDb?.stop();
  }, 60_000);

  async function seedUser(opts: {
    id: string;
    login: string;
    name: string;
    email: string;
    role?: "admin" | "user";
    emailVerified?: boolean;
    banned?: boolean;
    banReason?: string | null;
    personStatus?: "active" | "disabled";
  }): Promise<{ userId: string; personId: string }> {
    const person = await db
      .insertInto("person")
      .values({
        login: opts.login,
        full_name: opts.name,
        email: opts.email,
        kind: "employee",
        status: opts.personStatus ?? "active",
        disabled_at: opts.personStatus === "disabled" ? clock.now() : null,
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();

    await db
      .insertInto("auth_user")
      .values({
        id: opts.id,
        name: opts.name,
        email: opts.email,
        email_verified: opts.emailVerified ?? true,
        role: opts.role ?? "user",
        banned: opts.banned ?? false,
        ban_reason: opts.banReason ?? null,
        person_id: person.id,
        locale: "en",
      })
      .execute();

    return { userId: opts.id, personId: person.id };
  }

  it("handles bootstrap, role grants/revocations, guards, concurrent revoke race, ban/unban, and sessions", async () => {
    const u1 = await seedUser({
      id: "core-u1",
      login: "core.one",
      name: "Core One",
      email: "core.one@example.com",
      emailVerified: true,
    });
    const u2 = await seedUser({
      id: "core-u2",
      login: "core.two",
      name: "Core Two",
      email: "core.two@example.com",
      emailVerified: true,
    });
    const u3 = await seedUser({
      id: "core-u3",
      login: "core.three",
      name: "Core Three",
      email: "core.three@example.com",
      emailVerified: false,
    });

    // Unverified email is never bootstrapped
    const unverifiedBootstrap = await bootstrapFirstAdmin(db, {
      bootstrapAdmin: "core.three@example.com",
      clock,
      source: "migrate",
    });
    expect(unverifiedBootstrap).toEqual({ bootstrapped: false });

    // Verified email bootstraps first admin and writes audit event
    const firstBootstrap = await bootstrapFirstAdmin(db, {
      bootstrapAdmin: "CORE.ONE@EXAMPLE.COM",
      clock,
      source: "migrate",
    });
    expect(firstBootstrap).toEqual({ bootstrapped: true, userId: u1.userId });
    expect(await countActiveAdmins(db, clock)).toBe(1);

    // Subsequent bootstrap when admin exists is a no-op
    const secondBootstrap = await bootstrapFirstAdmin(db, {
      bootstrapAdmin: "core.two@example.com",
      clock,
      source: "migrate",
    });
    expect(secondBootstrap).toEqual({ bootstrapped: false });

    const admin1Actor: Actor = {
      kind: "user",
      userId: u1.userId,
      personId: Number(u1.personId),
      login: "core.one",
      role: "admin",
      locale: "en",
    };
    const regularActor: Actor = {
      kind: "user",
      userId: u2.userId,
      personId: Number(u2.personId),
      login: "core.two",
      role: "user",
      locale: "en",
    };

    // Regular user cannot call user management functions
    await expect(listAdminUsers(db, regularActor, {}, clock)).rejects.toThrow(AppError);
    await expect(grantAdminRole(db, regularActor, u3.userId, { clock })).rejects.toThrow(AppError);

    // Self-role and self-ban guards
    try {
      await grantAdminRole(db, admin1Actor, u1.userId, { clock });
      throw new Error("Expected own_role error");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("forbidden");
      expect((err as AppError).details).toEqual({ reason: "own_role" });
    }
    try {
      await revokeAdminRole(db, admin1Actor, u1.userId, { clock });
      throw new Error("Expected own_role error");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("forbidden");
      expect((err as AppError).details).toEqual({ reason: "own_role" });
    }
    try {
      await banUser(db, admin1Actor, u1.userId, { reason: "test" }, { clock });
      throw new Error("Expected own_role error");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("forbidden");
      expect((err as AppError).details).toEqual({ reason: "own_role" });
    }

    // Grant admin to u2 and u3; then test concurrent revoke race against u1 & u2
    await grantAdminRole(db, admin1Actor, u2.userId, { clock });
    expect(await countActiveAdmins(db, clock)).toBe(2);

    const admin2Actor: Actor = {
      kind: "user",
      userId: u2.userId,
      personId: Number(u2.personId),
      login: "core.two",
      role: "admin",
      locale: "en",
    };

    // Concurrent attempt: admin2 revokes admin1 while admin1 revokes admin2 -> only 1 succeeds, 1 hits last_admin
    const [r1, r2] = await Promise.allSettled([
      revokeAdminRole(db, admin2Actor, u1.userId, { clock }),
      revokeAdminRole(db, admin1Actor, u2.userId, { clock }),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const raceReason = rejected[0]?.reason;
    expect(raceReason).toBeInstanceOf(AppError);
    if (!(raceReason instanceof AppError)) {
      throw new Error("Expected AppError rejection");
    }
    expect(raceReason.code).toBe("conflict");
    expect(raceReason.details).toEqual({ reason: "last_admin" });
    expect(await countActiveAdmins(db, clock)).toBe(1);

    // Ensure u1 is admin again for remaining checks
    const demotedUser = fulfilled[0]?.value.id;
    if (demotedUser === u1.userId) {
      await grantAdminRole(db, admin2Actor, u1.userId, { clock });
      await revokeAdminRole(db, admin1Actor, u2.userId, { clock });
    }

    // Banned admin cannot revoke or block the sole remaining active admin
    await grantAdminRole(db, admin1Actor, u2.userId, { clock });
    await banUser(db, admin1Actor, u2.userId, { reason: "Suspended" }, { clock });
    expect(await countActiveAdmins(db, clock)).toBe(1);

    try {
      await revokeAdminRole(db, admin2Actor, u1.userId, { clock });
      throw new Error("Expected last_admin conflict");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("conflict");
      expect((err as AppError).details).toEqual({ reason: "last_admin" });
    }

    try {
      await banUser(db, admin2Actor, u1.userId, { reason: "Attempted ban" }, { clock });
      throw new Error("Expected last_admin conflict");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("conflict");
      expect((err as AppError).details).toEqual({ reason: "last_admin" });
    }
    expect(await countActiveAdmins(db, clock)).toBe(1);

    // Unban u2, then verify concurrent ban race leaves one active admin
    const unbannedU2 = await unbanUser(
      db,
      admin1Actor,
      u2.userId,
      { reason: "Cleared" },
      { clock },
    );
    expect(unbannedU2.banned).toBe(false);
    expect(unbannedU2.banReason).toBeUndefined();

    const [banR1, banR2] = await Promise.allSettled([
      banUser(db, admin2Actor, u1.userId, { reason: "Ban u1" }, { clock }),
      banUser(db, admin1Actor, u2.userId, { reason: "Ban u2" }, { clock }),
    ]);
    const banFulfilled = [banR1, banR2].filter((r) => r.status === "fulfilled");
    const banRejected = [banR1, banR2].filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(banFulfilled).toHaveLength(1);
    expect(banRejected).toHaveLength(1);
    const banRaceReason = banRejected[0]?.reason;
    expect(banRaceReason).toBeInstanceOf(AppError);
    if (!(banRaceReason instanceof AppError)) {
      throw new Error("Expected AppError rejection");
    }
    expect(banRaceReason.code).toBe("conflict");
    expect(banRaceReason.details).toEqual({ reason: "last_admin" });
    expect(await countActiveAdmins(db, clock)).toBe(1);

    // Restore u1 as active unbanned admin and demote u2
    const bannedUserId = banFulfilled[0]?.value.id;
    if (bannedUserId === u1.userId) {
      await unbanUser(db, admin2Actor, u1.userId, { reason: "Restored" }, { clock });
    } else {
      await unbanUser(db, admin1Actor, u2.userId, { reason: "Restored" }, { clock });
    }
    await revokeAdminRole(db, admin1Actor, u2.userId, { clock });

    // Idempotent role mutations do not emit duplicate role audit events
    const roleAuditCountBefore = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.count<string>("id").as("count"))
      .where("action", "in", ["role.granted", "role.revoked"])
      .executeTakeFirstOrThrow();
    const noopRevoke = await revokeAdminRole(db, admin1Actor, u2.userId, { clock });
    expect(noopRevoke.role).toBe("user");
    await grantAdminRole(db, admin1Actor, u2.userId, { clock });
    const roleAuditAfterGrant = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.count<string>("id").as("count"))
      .where("action", "in", ["role.granted", "role.revoked"])
      .executeTakeFirstOrThrow();
    expect(Number(roleAuditAfterGrant.count)).toBe(Number(roleAuditCountBefore.count) + 1);
    const noopGrant = await grantAdminRole(db, admin1Actor, u2.userId, { clock });
    expect(noopGrant.role).toBe("admin");
    const roleAuditAfterNoopGrant = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.count<string>("id").as("count"))
      .where("action", "in", ["role.granted", "role.revoked"])
      .executeTakeFirstOrThrow();
    expect(Number(roleAuditAfterNoopGrant.count)).toBe(Number(roleAuditAfterGrant.count));
    await revokeAdminRole(db, admin1Actor, u2.userId, { clock });

    // Secret in ban reason fails validation in audit and rolls back the ban atomically
    await expect(
      banUser(
        db,
        admin1Actor,
        u2.userId,
        { reason: "leaked secret-xyz-123" },
        { clock, secretValues: ["secret-xyz-123"] },
      ),
    ).rejects.toThrow(AppError);
    const afterFailedBan = await listAdminUsers(db, admin1Actor, { q: "core.two" }, clock);
    expect(afterFailedBan.items[0]?.banned).toBe(false);

    // Sessions list and revoke
    await db
      .insertInto("auth_session")
      .values([
        {
          id: "sess-1",
          user_id: u2.userId,
          token: "tok-1",
          expires_at: new Date("2026-06-02T10:00:00.000Z"),
          ip_address: "198.51.100.10",
          user_agent: "dopusk-test",
        },
        {
          id: "sess-2",
          user_id: u2.userId,
          token: "tok-2",
          expires_at: new Date("2026-06-02T12:00:00.000Z"),
        },
      ])
      .execute();

    const sessionsBefore = await listUserSessions(db, admin1Actor, u2.userId);
    expect(sessionsBefore.items).toHaveLength(2);

    const revoked = await revokeUserSessions(db, admin1Actor, u2.userId, { clock });
    expect(revoked).toEqual({ revoked: 2 });
    expect((await listUserSessions(db, admin1Actor, u2.userId)).items).toHaveLength(0);

    // List pagination (limit 2 across 3 users, admins sorted first)
    const page1 = await listAdminUsers(db, admin1Actor, { limit: 2 }, clock);
    expect(page1.items).toHaveLength(2);
    expect(page1.items[0]?.role).toBe("admin");
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listAdminUsers(
      db,
      admin1Actor,
      { limit: 2, cursor: page1.nextCursor ?? undefined },
      clock,
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
  }, 60_000);

  it("evaluates bootstrap sign-in rule and runs CLI set-role and reactivate with audit events", async () => {
    const sys = await db
      .insertInto("target_system")
      .values({ code: "kc-cli", name: "KC", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();

    const ent = await db
      .insertInto("entitlement")
      .values({
        system_id: sys.id,
        code: "dev",
        name: "Dev",
        external_ref: JSON.stringify({ object: "/dev" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const offboarded = await seedUser({
      id: "cli-u1",
      login: "offboarded.user",
      name: "Offboarded User",
      email: "offboarded@example.com",
      role: "user",
      banned: true,
      banReason: "Offboarded",
      personStatus: "disabled",
    });

    await db
      .insertInto("external_account")
      .values({
        system_id: sys.id,
        external_id: "sub-offboarded",
        login: "offboarded.user",
        person_id: offboarded.personId,
        disabled_at: clock.now(),
      })
      .execute();

    // Grant stays revoked after reactivation
    await db
      .insertInto("access_grant")
      .values({
        person_id: offboarded.personId,
        entitlement_id: ent.id,
        origin: "import",
        status: "revoked",
        revoke_reason: "offboarding",
        revoked_at: clock.now(),
      })
      .execute();

    // CLI reactivate
    const reactivated = await cliReactivatePerson(db, {
      login: "offboarded.user",
      clock,
      outbox,
      connectorSchemas: {},
    });
    expect(reactivated).toEqual({
      personId: Number(offboarded.personId),
      login: "offboarded.user",
      previousStatus: "disabled",
      userUnblocked: true,
      accountsReenabled: 1,
    });

    const personRow = await db
      .selectFrom("person")
      .select(["status", "disabled_at"])
      .where("id", "=", offboarded.personId)
      .executeTakeFirstOrThrow();
    expect(personRow).toEqual({ status: "active", disabled_at: null });

    const userRow = await db
      .selectFrom("auth_user")
      .select(["banned", "ban_reason"])
      .where("id", "=", offboarded.userId)
      .executeTakeFirstOrThrow();
    expect(userRow).toEqual({ banned: false, ban_reason: null });

    const accountRow = await db
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("person_id", "=", offboarded.personId)
      .executeTakeFirstOrThrow();
    expect(accountRow.disabled_at).toBeNull();

    const grantRow = await db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("person_id", "=", offboarded.personId)
      .executeTakeFirstOrThrow();
    expect(grantRow).toEqual({ status: "revoked", revoke_reason: "offboarding" });

    // CLI set-role
    const promoted = await cliSetUserRole(db, {
      email: "offboarded@example.com",
      role: "admin",
      clock,
    });
    expect(promoted.previousRole).toBe("user");
    expect(promoted.user.role).toBe("admin");

    const grantedCountBeforeNoop = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.count<string>("id").as("count"))
      .where("action", "=", "role.granted")
      .executeTakeFirstOrThrow();
    const noopCliPromote = await cliSetUserRole(db, {
      email: "offboarded@example.com",
      role: "admin",
      clock,
    });
    expect(noopCliPromote.previousRole).toBe("admin");
    expect(noopCliPromote.user.role).toBe("admin");
    const grantedCountAfterNoop = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.count<string>("id").as("count"))
      .where("action", "=", "role.granted")
      .executeTakeFirstOrThrow();
    expect(Number(grantedCountAfterNoop.count)).toBe(Number(grantedCountBeforeNoop.count));

    const legacyCli = await seedUser({
      id: "cli-u-legacy-space",
      login: "legacy.cli.space",
      name: "Legacy CLI Space",
      email: "legacy.cli@example.com",
      role: "user",
    });
    const promotedLegacy = await cliSetUserRole(db, {
      email: "legacy.cli@example.com",
      role: "admin",
      clock,
    });
    expect(promotedLegacy.user.id).toBe(legacyCli.userId);
    expect(promotedLegacy.previousRole).toBe("user");
    expect(promotedLegacy.user.role).toBe("admin");
    await cliSetUserRole(db, {
      email: "  LEGACY.CLI@example.com\t",
      role: "user",
      clock,
    });

    const cliUsers = await cliListUsers(db, clock);
    expect(cliUsers.some((u) => u.id === offboarded.userId && u.role === "admin")).toBe(true);

    const cliAuditEvents = await db
      .selectFrom("audit_event")
      .select(["actor_kind", "action", "object_type"])
      .where("actor_kind", "=", "system")
      .execute();
    expect(cliAuditEvents.some((e) => e.action === "person.reactivated")).toBe(true);
    expect(cliAuditEvents.some((e) => e.action === "role.granted")).toBe(true);
    expect(cliAuditEvents.some((e) => e.action === "cli.command")).toBe(true);

    // evaluateOidcSignInWithBootstrap rejects when an admin already exists
    const decisionWithAdmin = await evaluateOidcSignInWithBootstrap(db, {
      action: "create-user",
      email: "newboot@example.com",
      emailVerified: true,
      identitySystem: "kc-cli",
      bootstrapAdmin: "newboot@example.com",
      clock,
    });
    expect(decisionWithAdmin).toEqual({ allowed: false, reason: "registration_closed" });
  }, 60_000);

  it("emits role, bootstrap, and CLI notifications atomically, skips no-ops, and audits cliListUsers", async () => {
    const uBoot = await seedUser({
      id: "notif-u1",
      login: "notif.boot",
      name: "Notif Boot",
      email: "notif.boot@example.com",
    });
    const uTarget = await seedUser({
      id: "notif-u2",
      login: "notif.target",
      name: "Notif Target",
      email: "notif.target@example.com",
    });

    // Clear existing admins so bootstrapFirstAdmin can promote uBoot
    await testDb.ownerDb
      .updateTable("auth_user")
      .set({ role: "user" })
      .where("role", "=", "admin")
      .execute();

    const events: Array<{ event: string; dedupeKey: string; payload: Record<string, unknown> }> =
      [];
    const captureNotify = async (
      _trx: unknown,
      event: { event: string; dedupeKey: string; payload: Record<string, unknown> },
    ) => {
      events.push(event);
    };

    const countAuditEvents = async (action: string): Promise<number> => {
      const row = await db
        .selectFrom("audit_event")
        .select((eb) => eb.fn.count<string>("id").as("count"))
        .where("action", "=", action)
        .executeTakeFirstOrThrow();
      return Number(row.count);
    };

    // Rollback on notify failure leaves user as user and writes no audit event
    const failingNotify = async () => {
      throw new Error("notify failed");
    };
    const bootAuditsBeforeFail = await countAuditEvents("admin.bootstrapped");
    await expect(
      bootstrapFirstAdmin(db, {
        bootstrapAdmin: "notif.boot@example.com",
        clock,
        source: "sign_in",
        notify: failingNotify,
      }),
    ).rejects.toThrow("notify failed");
    const afterFailedBoot = await db
      .selectFrom("auth_user")
      .select(["role"])
      .where("id", "=", uBoot.userId)
      .executeTakeFirstOrThrow();
    expect(afterFailedBoot.role).toBe("user");
    expect(await countAuditEvents("admin.bootstrapped")).toBe(bootAuditsBeforeFail);

    // Successful bootstrapFirstAdmin emits role.first_admin once
    const bootRes = await bootstrapFirstAdmin(db, {
      bootstrapAdmin: "notif.boot@example.com",
      clock,
      source: "sign_in",
      notify: captureNotify,
    });
    expect(bootRes).toEqual({ bootstrapped: true, userId: uBoot.userId });
    await bootstrapFirstAdmin(db, {
      bootstrapAdmin: "notif.target@example.com",
      clock,
      source: "sign_in",
      notify: captureNotify,
    });
    expect(events.filter((e) => e.event === "role.first_admin")).toHaveLength(1);
    expect(events[0]?.payload).toEqual({
      personName: "Notif Boot",
      occurredAt: clock.now().toISOString(),
    });

    const bootActor: Actor = {
      kind: "user",
      userId: uBoot.userId,
      personId: Number(uBoot.personId),
      login: "notif.boot",
      role: "admin",
      locale: "en",
    };

    // grantAdminRole rolls back role and audit when notify throws
    const grantAuditsBeforeFail = await countAuditEvents("role.granted");
    await expect(
      grantAdminRole(db, bootActor, uTarget.userId, {
        clock,
        notify: failingNotify,
      }),
    ).rejects.toThrow("notify failed");
    const targetAfterFailedGrant = await db
      .selectFrom("auth_user")
      .select(["role"])
      .where("id", "=", uTarget.userId)
      .executeTakeFirstOrThrow();
    expect(targetAfterFailedGrant.role).toBe("user");
    expect(await countAuditEvents("role.granted")).toBe(grantAuditsBeforeFail);

    // grantAdminRole emits role.granted; repeated call is a no-op
    await grantAdminRole(db, bootActor, uTarget.userId, {
      clock,
      notify: captureNotify,
    });
    await grantAdminRole(db, bootActor, uTarget.userId, {
      clock,
      notify: captureNotify,
    });
    const grantedEvents = events.filter((e) => e.event === "role.granted");
    expect(grantedEvents).toHaveLength(1);
    expect(grantedEvents[0]?.payload).toEqual({
      personName: "Notif Target",
      actorName: "Notif Boot",
      occurredAt: clock.now().toISOString(),
    });

    // revokeAdminRole rolls back role and audit when notify throws
    const revokeAuditsBeforeFail = await countAuditEvents("role.revoked");
    await expect(
      revokeAdminRole(db, bootActor, uTarget.userId, {
        clock,
        notify: failingNotify,
      }),
    ).rejects.toThrow("notify failed");
    const targetAfterFailedRevoke = await db
      .selectFrom("auth_user")
      .select(["role"])
      .where("id", "=", uTarget.userId)
      .executeTakeFirstOrThrow();
    expect(targetAfterFailedRevoke.role).toBe("admin");
    expect(await countAuditEvents("role.revoked")).toBe(revokeAuditsBeforeFail);

    // revokeAdminRole emits role.removed; repeated call is a no-op
    await revokeAdminRole(db, bootActor, uTarget.userId, {
      clock,
      notify: captureNotify,
    });
    await revokeAdminRole(db, bootActor, uTarget.userId, {
      clock,
      notify: captureNotify,
    });
    const removedEvents = events.filter((e) => e.event === "role.removed");
    expect(removedEvents).toHaveLength(1);
    expect(removedEvents[0]?.payload).toEqual({
      personName: "Notif Target",
      actorName: "Notif Boot",
      occurredAt: clock.now().toISOString(),
    });

    // cliSetUserRole rolls back role and audits when notify throws
    const cliAuditsBeforeRoleFail = await countAuditEvents("cli.command");
    const grantAuditsBeforeCliFail = await countAuditEvents("role.granted");
    await expect(
      cliSetUserRole(db, {
        email: "notif.target@example.com",
        role: "admin",
        clock,
        notify: failingNotify,
      }),
    ).rejects.toThrow("notify failed");
    const targetAfterFailedCliRole = await db
      .selectFrom("auth_user")
      .select(["role"])
      .where("id", "=", uTarget.userId)
      .executeTakeFirstOrThrow();
    expect(targetAfterFailedCliRole.role).toBe("user");
    expect(await countAuditEvents("cli.command")).toBe(cliAuditsBeforeRoleFail);
    expect(await countAuditEvents("role.granted")).toBe(grantAuditsBeforeCliFail);

    // cliSetUserRole emits cli.role_changed only when role changes
    await cliSetUserRole(db, {
      email: "notif.target@example.com",
      role: "admin",
      clock,
      notify: captureNotify,
    });
    await cliSetUserRole(db, {
      email: "notif.target@example.com",
      role: "admin",
      clock,
      notify: captureNotify,
    });
    const cliRoleEvents = events.filter((e) => e.event === "cli.role_changed");
    expect(cliRoleEvents).toHaveLength(1);
    expect(cliRoleEvents[0]?.payload).toEqual({
      personName: "Notif Target",
      role: "admin",
      occurredAt: clock.now().toISOString(),
    });

    // cliReactivatePerson rolls back person status and audits when notify throws
    await testDb.ownerDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", uTarget.personId)
      .execute();
    const cliAuditsBeforeReactivateFail = await countAuditEvents("cli.command");
    const reactivateAuditsBeforeFail = await countAuditEvents("person.reactivated");
    await expect(
      cliReactivatePerson(db, {
        login: "notif.target",
        clock,
        outbox,
        connectorSchemas: {},
        notify: failingNotify,
      }),
    ).rejects.toThrow("notify failed");
    const personAfterFailedReactivate = await db
      .selectFrom("person")
      .select(["status"])
      .where("id", "=", uTarget.personId)
      .executeTakeFirstOrThrow();
    expect(personAfterFailedReactivate.status).toBe("disabled");
    expect(await countAuditEvents("cli.command")).toBe(cliAuditsBeforeReactivateFail);
    expect(await countAuditEvents("person.reactivated")).toBe(reactivateAuditsBeforeFail);

    // cliReactivatePerson emits cli.person_reactivated only when reactivation changes state
    await cliReactivatePerson(db, {
      login: "notif.target",
      clock,
      outbox,
      connectorSchemas: {},
      notify: captureNotify,
    });
    await cliReactivatePerson(db, {
      login: "notif.target",
      clock,
      outbox,
      connectorSchemas: {},
      notify: captureNotify,
    });
    const cliReactivateEvents = events.filter((e) => e.event === "cli.person_reactivated");
    expect(cliReactivateEvents).toHaveLength(1);
    expect(cliReactivateEvents[0]?.payload).toEqual({
      personId: Number(uTarget.personId),
      personName: "Notif Target",
      occurredAt: clock.now().toISOString(),
    });

    // Re-bootstrapping the same user after demoting all admins produces a distinct dedupeKey
    await cliSetUserRole(db, {
      email: "notif.boot@example.com",
      role: "user",
      clock,
    });
    await cliSetUserRole(db, {
      email: "notif.target@example.com",
      role: "user",
      clock,
    });
    await bootstrapFirstAdmin(db, {
      bootstrapAdmin: "notif.boot@example.com",
      clock,
      source: "sign_in",
      notify: captureNotify,
    });
    const bootKeys = events.filter((e) => e.event === "role.first_admin").map((e) => e.dedupeKey);
    expect(bootKeys).toHaveLength(2);
    expect(bootKeys[0]).not.toBe(bootKeys[1]);

    // cliListUsers writes cli.command audit event
    const auditCountBefore = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.count<string>("id").as("count"))
      .where("action", "=", "cli.command")
      .executeTakeFirstOrThrow();
    const listed = await cliListUsers(db, clock);
    const listAudits = await db
      .selectFrom("audit_event")
      .select(["action", "actor_kind", "object_type", "details"])
      .where("action", "=", "cli.command")
      .orderBy("id", "desc")
      .execute();
    expect(listAudits.length).toBe(Number(auditCountBefore.count) + 1);
    expect(listAudits[0]).toMatchObject({
      action: "cli.command",
      actor_kind: "system",
      object_type: "cli",
      details: {
        command: "admin list",
        count: listed.length,
      },
    });
  }, 60_000);

  it("refuses bootstrapAdmin for emailTrust: never and accepts emailTrust: always without emailVerified", async () => {
    const email = "trust.boot@example.com";
    const admins = await db
      .selectFrom("auth_user")
      .select("id")
      .where("role", "=", "admin")
      .execute();
    for (const adminRow of admins) {
      await db
        .updateTable("auth_user")
        .set({ role: "user" })
        .where("id", "=", adminRow.id)
        .execute();
    }

    try {
      expect(
        await evaluateOidcSignInWithBootstrap(db, {
          action: "create-user",
          sub: "never-boot-sub",
          email,
          emailVerified: true,
          emailTrust: "never",
          bootstrapAdmin: email,
          clock,
        }),
      ).toEqual({ allowed: false, reason: "registration_closed" });

      expect(
        await evaluateOidcSignInWithBootstrap(db, {
          action: "create-user",
          sub: "always-boot-sub",
          email,
          emailVerified: false,
          emailTrust: "always",
          bootstrapAdmin: email,
          clock,
        }),
      ).toEqual({ allowed: true, matchedStep: "bootstrap_admin" });

      const neverUserPerson = await db
        .insertInto("person")
        .values({
          login: "trust.boot.never",
          full_name: "Trust Boot Never",
          email: null,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("auth_user")
        .values({
          id: "u-trust-boot-never",
          name: "Trust Boot Never",
          email,
          email_verified: true,
          role: "user",
          banned: false,
          person_id: neverUserPerson.id,
          locale: "en",
        })
        .execute();

      const bootNeverResult = await bootstrapFirstAdmin(db, {
        userId: "u-trust-boot-never",
        email,
        emailTrust: "never",
        bootstrapAdmin: email,
        clock,
        source: "sign_in",
      });
      expect(bootNeverResult).toEqual({ bootstrapped: false });
    } finally {
      await db.deleteFrom("auth_user").where("id", "=", "u-trust-boot-never").execute();
      await db.deleteFrom("person").where("login", "=", "trust.boot.never").execute();
      for (const adminRow of admins) {
        await db
          .updateTable("auth_user")
          .set({ role: "admin" })
          .where("id", "=", adminRow.id)
          .execute();
      }
    }
  });

  it("deletes the blocked user's sessions in the same transaction as the block", async () => {
    const admin = await seedUser({
      id: "ban-admin",
      login: "ban.admin",
      name: "Ban Admin",
      email: "ban.admin@example.com",
      role: "admin",
    });
    const target = await seedUser({
      id: "ban-target",
      login: "ban.target",
      name: "Ban Target",
      email: "ban.target@example.com",
    });
    const bystander = await seedUser({
      id: "ban-bystander",
      login: "ban.bystander",
      name: "Ban Bystander",
      email: "ban.bystander@example.com",
    });
    const actor: Actor = {
      kind: "user",
      userId: admin.userId,
      personId: Number(admin.personId),
      login: "ban.admin",
      role: "admin",
      locale: "en",
    };
    const expiresAt = new Date("2026-06-02T10:00:00.000Z");
    await db
      .insertInto("auth_session")
      .values([
        { id: "ban-s1", user_id: target.userId, token: "ban-t1", expires_at: expiresAt },
        { id: "ban-s2", user_id: target.userId, token: "ban-t2", expires_at: expiresAt },
        { id: "ban-s3", user_id: bystander.userId, token: "ban-t3", expires_at: expiresAt },
      ])
      .execute();
    const sessionIds = async () =>
      (
        await db
          .selectFrom("auth_session")
          .select("id")
          .where("id", "like", "ban-s%")
          .orderBy("id")
          .execute()
      ).map((row) => row.id);

    await expect(
      banUser(
        db,
        actor,
        target.userId,
        { reason: "leaked secret-xyz-123" },
        { clock, secretValues: ["secret-xyz-123"] },
      ),
    ).rejects.toThrow(AppError);
    expect(await sessionIds()).toEqual(["ban-s1", "ban-s2", "ban-s3"]);

    const blocked = await banUser(db, actor, target.userId, { reason: "Suspended" }, { clock });
    expect(blocked.banned).toBe(true);
    expect(await sessionIds()).toEqual(["ban-s3"]);

    await unbanUser(db, actor, target.userId, {}, { clock });
    expect(await sessionIds()).toEqual(["ban-s3"]);
  });
});
