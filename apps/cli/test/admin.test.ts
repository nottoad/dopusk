import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";

const REPO_ROOT = join(import.meta.dir, "../../..");
const CLI_MAIN = join(REPO_ROOT, "apps/cli/src/main.ts");
const CONFIG_PATH = join(REPO_ROOT, "config.example.yaml");

function runCli(
  dbUrl: string,
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): { exitCode: number | null; stdout: string; stderr: string } {
  const envArgs = [
    "DOPUSK_ENV=test",
    `DOPUSK_CONFIG=${CONFIG_PATH}`,
    `DOPUSK_DATABASE_URL=${dbUrl}`,
    ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`),
  ];

  const proc = Bun.spawnSync(
    ["/usr/bin/env", ...envArgs, process.execPath, "run", CLI_MAIN, ...args],
    {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("dopusk admin CLI and migrate bootstrap", () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await createTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("runs dopusk admin list, set-role, reactivate, and migrate bootstrap with system audit events", async () => {
    const db = testDb.ownerDb;
    const sys = await db
      .insertInto("target_system")
      .values({ code: "keycloak-cli", name: "Keycloak", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();

    const bootPerson = await db
      .insertInto("person")
      .values({
        login: "alex.cli",
        full_name: "Alex CLI",
        email: "alex.cli@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("auth_user")
      .values({
        id: "cli-auth-1",
        name: "Alex CLI",
        email: "alex.cli@example.com",
        email_verified: true,
        role: "user",
        banned: false,
        person_id: bootPerson.id,
        locale: "en",
      })
      .execute();

    const offboardedPerson = await db
      .insertInto("person")
      .values({
        login: "offboarded.cli",
        full_name: "Offboarded CLI",
        email: "offboarded.cli@example.com",
        kind: "employee",
        status: "disabled",
        disabled_at: new Date("2026-06-01T08:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("auth_user")
      .values({
        id: "cli-auth-2",
        name: "Offboarded CLI",
        email: "offboarded.cli@example.com",
        email_verified: true,
        role: "user",
        banned: true,
        ban_reason: "Offboarded",
        person_id: offboardedPerson.id,
        locale: "en",
      })
      .execute();

    await db
      .insertInto("external_account")
      .values({
        system_id: sys.id,
        external_id: "sub-offboarded-cli",
        login: "offboarded.cli",
        person_id: offboardedPerson.id,
        disabled_at: new Date("2026-06-01T08:00:00.000Z"),
      })
      .execute();

    // 1. migrate with DOPUSK_BOOTSTRAP_ADMIN promotes existing verified active user when no admin exists
    const migrateBoot = runCli(testDb.url, ["migrate"], {
      DOPUSK_BOOTSTRAP_ADMIN: "alex.cli@example.com",
    });
    expect(migrateBoot.exitCode).toBe(0);

    const afterBoot = await db
      .selectFrom("auth_user")
      .select(["role"])
      .where("id", "=", "cli-auth-1")
      .executeTakeFirstOrThrow();
    expect(afterBoot.role).toBe("admin");

    const firstAdminNotifs = await db
      .selectFrom("notification")
      .selectAll()
      .where("event", "=", "role.first_admin")
      .execute();
    expect(firstAdminNotifs).toHaveLength(1);
    expect(firstAdminNotifs[0]).toMatchObject({
      event: "role.first_admin",
      channel: "access-ops",
      status: "pending",
      payload: {
        personName: "Alex CLI",
      },
    });

    // Repeated migrate with DOPUSK_BOOTSTRAP_ADMIN does not produce a second notification
    const migrateBootRepeat = runCli(testDb.url, ["migrate"], {
      DOPUSK_BOOTSTRAP_ADMIN: "alex.cli@example.com",
    });
    expect(migrateBootRepeat.exitCode).toBe(0);
    const firstAdminNotifsAfterRepeat = await db
      .selectFrom("notification")
      .select(["id"])
      .where("event", "=", "role.first_admin")
      .execute();
    expect(firstAdminNotifsAfterRepeat).toHaveLength(1);

    // 2. dopusk admin set-role demotes and promotes with audit events and notifications
    const demoteRes = runCli(testDb.appUrl, ["admin", "set-role", "alex.cli@example.com", "user"]);
    expect(demoteRes.exitCode).toBe(0);
    expect(demoteRes.stdout).toContain("admin -> user");

    // Re-bootstrapping the same user when no admin remains emits a second role.first_admin notification
    const reBootRes = runCli(testDb.url, ["migrate"], {
      DOPUSK_BOOTSTRAP_ADMIN: "alex.cli@example.com",
    });
    expect(reBootRes.exitCode).toBe(0);
    const firstAdminNotifsAfterReBoot = await db
      .selectFrom("notification")
      .select(["id"])
      .where("event", "=", "role.first_admin")
      .execute();
    expect(firstAdminNotifsAfterReBoot).toHaveLength(2);

    const demoteAgainRes = runCli(testDb.appUrl, [
      "admin",
      "set-role",
      "alex.cli@example.com",
      "user",
    ]);
    expect(demoteAgainRes.exitCode).toBe(0);

    const promoteRes = runCli(testDb.appUrl, [
      "admin",
      "set-role",
      "alex.cli@example.com",
      "admin",
    ]);
    expect(promoteRes.exitCode).toBe(0);
    expect(promoteRes.stdout).toContain("user -> admin");

    // Repeated set-role with the same role emits no second notification
    const repeatPromoteRes = runCli(testDb.appUrl, [
      "admin",
      "set-role",
      "alex.cli@example.com",
      "admin",
    ]);
    expect(repeatPromoteRes.exitCode).toBe(0);

    const roleChangedNotifs = await db
      .selectFrom("notification")
      .select(["event", "channel", "payload"])
      .where("event", "=", "cli.role_changed")
      .orderBy("id", "asc")
      .execute();
    expect(roleChangedNotifs).toHaveLength(3);
    expect(roleChangedNotifs[0]?.payload).toMatchObject({
      personName: "Alex CLI",
      role: "user",
    });
    expect(roleChangedNotifs[1]?.payload).toMatchObject({
      personName: "Alex CLI",
      role: "user",
    });
    expect(roleChangedNotifs[2]?.payload).toMatchObject({
      personName: "Alex CLI",
      role: "admin",
    });

    // 3. dopusk admin list outputs users and records cli.command audit event
    const listRes = runCli(testDb.appUrl, ["admin", "list"]);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain("admin\talex.cli@example.com\talex.cli\tactive");
    expect(listRes.stdout).toContain("user\toffboarded.cli@example.com\toffboarded.cli\tbanned");

    const listAudits = await db
      .selectFrom("audit_event")
      .select(["action", "actor_kind", "object_type", "details"])
      .where("action", "=", "cli.command")
      .execute();
    expect(
      listAudits.some(
        (a) =>
          a.actor_kind === "system" &&
          a.object_type === "cli" &&
          (a.details as { command?: string; count?: number }).command === "admin list" &&
          (a.details as { command?: string; count?: number }).count === 2,
      ),
    ).toBe(true);

    // 4. dopusk admin reactivate restores person, clears ban and account disabled_at, and notifies
    const reactivateRes = runCli(testDb.appUrl, ["admin", "reactivate", "offboarded.cli"]);
    expect(reactivateRes.exitCode).toBe(0);
    expect(reactivateRes.stdout).toContain("Reactivated offboarded.cli");

    // Repeated reactivate on an already active person does not produce a second notification
    const repeatReactivateRes = runCli(testDb.appUrl, ["admin", "reactivate", "offboarded.cli"]);
    expect(repeatReactivateRes.exitCode).toBe(0);

    const reactivateNotifs = await db
      .selectFrom("notification")
      .select(["event", "channel", "payload"])
      .where("event", "=", "cli.person_reactivated")
      .execute();
    expect(reactivateNotifs).toHaveLength(1);
    expect(reactivateNotifs[0]).toMatchObject({
      event: "cli.person_reactivated",
      channel: "access-ops",
      payload: {
        personId: Number(offboardedPerson.id),
        personName: "Offboarded CLI",
      },
    });

    const notifyTasks = await db
      .selectFrom("outbox_task")
      .select(["id"])
      .where("operation", "=", "notify")
      .execute();
    expect(notifyTasks).toHaveLength(6);

    const personRow = await db
      .selectFrom("person")
      .select(["status", "disabled_at"])
      .where("id", "=", offboardedPerson.id)
      .executeTakeFirstOrThrow();
    expect(personRow).toEqual({ status: "active", disabled_at: null });

    const userRow = await db
      .selectFrom("auth_user")
      .select(["banned", "ban_reason"])
      .where("id", "=", "cli-auth-2")
      .executeTakeFirstOrThrow();
    expect(userRow).toEqual({ banned: false, ban_reason: null });

    const extRow = await db
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("person_id", "=", offboardedPerson.id)
      .executeTakeFirstOrThrow();
    expect(extRow.disabled_at).toBeNull();

    // 5. Invalid CLI arguments exit non-zero
    const badArgs = runCli(testDb.appUrl, [
      "admin",
      "set-role",
      "alex.cli@example.com",
      "superadmin",
    ]);
    expect(badArgs.exitCode).toBe(1);

    const missingUser = runCli(testDb.appUrl, ["admin", "reactivate", "missing.login"]);
    expect(missingUser.exitCode).toBe(1);

    const unknownCmd = runCli(testDb.appUrl, ["migrat"]);
    expect(unknownCmd.exitCode).toBe(2);
    expect(unknownCmd.stderr).toContain("Usage: dopusk");

    const emptyCmd = runCli(testDb.appUrl, []);
    expect(emptyCmd.exitCode).toBe(0);
    expect(emptyCmd.stdout).toContain("Usage: dopusk");

    const audits = await db
      .selectFrom("audit_event")
      .select(["action", "actor_kind"])
      .where("actor_kind", "=", "system")
      .execute();
    const actions = new Set(audits.map((a) => a.action));
    expect(actions.has("admin.bootstrapped")).toBe(true);
    expect(actions.has("role.revoked")).toBe(true);
    expect(actions.has("role.granted")).toBe(true);
    expect(actions.has("person.reactivated")).toBe(true);
    expect(actions.has("cli.command")).toBe(true);

    // 6. dopusk admin login-link issues a single-use hashed URL for active admins only
    const linkByEmail = runCli(testDb.appUrl, [
      "admin",
      "login-link",
      "alex.cli@example.com",
      "--ttl",
      "15",
      "--origin",
      "https://panel.example.test",
    ]);
    expect(linkByEmail.exitCode).toBe(0);
    expect(linkByEmail.stdout).toContain("https://panel.example.test/login#login-link=dpsk_ll_");
    expect(linkByEmail.stdout).toContain("15 min, single-use");
    expect(linkByEmail.stdout).toContain("Keep this link secret");

    const tokenMatch = linkByEmail.stdout.match(/login-link=(dpsk_ll_[A-Za-z0-9_-]{43})/);
    expect(tokenMatch?.[1]).toBeTruthy();
    const emittedToken = tokenMatch?.[1] ?? "";

    // Plaintext token is never stored in admin_login_token or audit_event
    const tokenRows = await db.selectFrom("admin_login_token").selectAll().execute();
    expect(tokenRows).toHaveLength(1);
    expect(tokenRows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenRows[0]?.token_hash).not.toBe(emittedToken);

    const linkAudits = await db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", "admin.login_link_issued")
      .execute();
    expect(linkAudits).toHaveLength(1);
    expect(JSON.stringify(linkAudits)).not.toContain(emittedToken);

    // Also works by person login
    const linkByLogin = runCli(testDb.appUrl, ["admin", "login-link", "alex.cli"]);
    expect(linkByLogin.exitCode).toBe(0);
    expect(linkByLogin.stdout).toContain("/login#login-link=dpsk_ll_");

    // Fails closed for non-admin, unknown target, bad TTL, and bad origin
    const nonAdminLink = runCli(testDb.appUrl, ["admin", "login-link", "offboarded.cli"]);
    expect(nonAdminLink.exitCode).toBe(1);

    const missingLink = runCli(testDb.appUrl, ["admin", "login-link", "nobody@example.com"]);
    expect(missingLink.exitCode).toBe(1);

    const badTtl = runCli(testDb.appUrl, ["admin", "login-link", "alex.cli", "--ttl", "99"]);
    expect(badTtl.exitCode).toBe(1);

    const badOrigin = runCli(testDb.appUrl, [
      "admin",
      "login-link",
      "alex.cli",
      "--origin",
      "javascript:alert(1)",
    ]);
    expect(badOrigin.exitCode).toBe(1);
  }, 60_000);
});
