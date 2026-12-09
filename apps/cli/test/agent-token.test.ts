import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { AUDIT_ACTION, digestAgentToken } from "@dopusk/core";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { z } from "zod";

const REPO_ROOT = join(import.meta.dir, "../../..");
const CLI_MAIN = join(REPO_ROOT, "apps/cli/src/main.ts");
const CONFIG_PATH = join(REPO_ROOT, "config.example.yaml");

type User = { kind: "user"; personId: number; userId: string };

describe("dopusk agent-token", () => {
  let testDb: TestDatabase;
  let requester: User;
  let admin: User;

  function newCredential(): string {
    return `dpsk_ag_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
  }

  async function seedUser(login: string, role: "admin" | "user"): Promise<User> {
    const { id: personId } = await testDb.appDb
      .insertInto("person")
      .values({ login, full_name: login, kind: "employee", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const userId = crypto.randomUUID();
    await testDb.appDb
      .insertInto("auth_user")
      .values({
        id: userId,
        person_id: personId,
        name: login,
        email: `${login}@example.com`,
        locale: "en",
        role,
      })
      .execute();
    return { kind: "user", personId: Number(personId), userId };
  }

  async function seedSession(user: User, expiresAt: Date, impersonatedBy?: string) {
    const token = crypto.randomUUID();
    await testDb.appDb
      .insertInto("auth_session")
      .values({
        id: crypto.randomUUID(),
        user_id: user.userId,
        token,
        expires_at: expiresAt,
        ...(impersonatedBy ? { impersonated_by: impersonatedBy } : {}),
      })
      .execute();
    return token;
  }

  function runCli(args: readonly string[], env: { credential?: string; session?: string } = {}) {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", "run", CLI_MAIN, ...args], {
      cwd: REPO_ROOT,
      env: {
        DOPUSK_ENV: "test",
        DOPUSK_CONFIG: CONFIG_PATH,
        DOPUSK_DATABASE_URL: testDb.appUrl,
        ...(env.credential ? { DOPUSK_MCP_TOKEN: env.credential } : {}),
        ...(env.session ? { DOPUSK_MCP_SESSION_TOKEN: env.session } : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    for (const secret of [env.credential, env.session, testDb.appUrl]) {
      if (secret) {
        expect(stdout.includes(secret) || stderr.includes(secret)).toBe(false);
      }
    }
    return { exitCode: proc.exitCode, stdout, stderr };
  }

  async function storedRow(id: string) {
    return testDb.appDb
      .selectFrom("agent_token")
      .select(["person_id", "token_hash", "scopes", "revoked_at"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    requester = await seedUser("requester", "user");
    admin = await seedUser("admin", "admin");
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("registers a credential for the signed-in person and lets only an administrator revoke it", async () => {
    const now = new Date();
    const later = new Date(now.getTime() + 3_600_000);
    const session = await seedSession(requester, later);
    const adminSession = await seedSession(admin, later);
    const credential = newCredential();

    const expired = runCli(["agent-token", "register"], {
      credential,
      session: await seedSession(requester, now),
    });
    expect(expired.exitCode).toBe(1);
    const impersonated = runCli(["agent-token", "register"], {
      credential,
      session: await seedSession(requester, later, admin.userId),
    });
    expect(impersonated.exitCode).toBe(1);
    expect(runCli(["agent-token", "register"], { session }).exitCode).toBe(1);
    expect(runCli(["agent-token", "register", "mcp:write"], { credential, session }).exitCode).toBe(
      1,
    );
    expect(runCli(["agent-token", "register"], { credential }).exitCode).toBe(1);

    const registration = runCli(["agent-token", "register"], { credential, session });
    expect(registration.exitCode).toBe(0);
    const { id } = z
      .object({ id: z.uuid(), expiresAt: z.iso.datetime() })
      .parse(JSON.parse(registration.stdout));
    const stored = await storedRow(id);
    expect(stored.person_id).toBe(String(requester.personId));
    expect(stored.token_hash === (await digestAgentToken(credential))).toBe(true);
    expect(stored.scopes).toEqual(["mcp:read"]);
    expect(stored.revoked_at).toBeNull();

    expect(runCli(["agent-token", "revoke", id], { session }).exitCode).toBe(1);
    expect((await storedRow(id)).revoked_at).toBeNull();
    expect(runCli(["agent-token", "revoke", "not-an-id"], { session: adminSession }).exitCode).toBe(
      1,
    );
    expect(runCli(["agent-token", "revoke", id], { session: adminSession }).exitCode).toBe(0);
    expect((await storedRow(id)).revoked_at).toBeInstanceOf(Date);

    const audit = await testDb.appDb
      .selectFrom("audit_event")
      .select(["actor_kind", "actor_id", "details"])
      .where("action", "=", AUDIT_ACTION.CLI_COMMAND_EXECUTED)
      .orderBy("id")
      .execute();
    expect(audit.filter(({ details }) => JSON.stringify(details).includes(id))).toMatchObject([
      {
        actor_kind: "user",
        actor_id: String(requester.personId),
        details: { command: "mcp register-token", credentialId: id },
      },
      {
        actor_kind: "user",
        actor_id: String(admin.personId),
        details: { command: "mcp revoke-token", credentialId: id },
      },
    ]);
  });

  it("prints the usage for an unknown subcommand", () => {
    const result = runCli(["agent-token", "list"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Usage: dopusk agent-token");
  });
});
