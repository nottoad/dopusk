import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ConnectorSecretRejectedError, type MutationResult } from "@dopusk/connector-kit";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { ManualClock, startPostgres } from "@dopusk/testing";
import { Client } from "pg";
import { createPostgresConnector } from "../src/index";
import { buildRdsIamAuthToken } from "../src/rds-iam";
import { DEFAULT_YANDEX_ORGANIZATION_ENDPOINT } from "../src/schema";
import type { YandexFetch } from "../src/yandex-mdb";

const FIXTURE_PASSWORD = "connector-fixture";
const role = { object: "app_ro" };
const reportsRole = { object: "reports_ro" };
const person = (login: string) => ({ login, fullName: "Example Person" });
const iamPerson = (iamSubjectId: string) => ({ ...person("yandex.login"), iamSubjectId });
const account = (externalId: string) => ({ externalId });
const permanent = (reason: string) => ({ kind: "permanent", reason });

let target: Awaited<ReturnType<typeof startPostgres>>;
let admin: Client;
let connector: ReturnType<typeof createPostgresConnector>;
let adminRole: string;
let yandexMdbLockUrl: string;

function urlFor(username: string, password = FIXTURE_PASSWORD): string {
  const url = new URL(target.url);
  url.username = username;
  url.password = password;
  return url.href;
}

function createConnector(connection: Record<string, unknown> = {}, urlEnv = urlFor("dopusk_conn")) {
  return createPostgresConnector({
    connection: {
      roles: ["app_ro"],
      protectedAccounts: ["protected_user"],
      ...connection,
    },
    secrets: { urlEnv },
  });
}

beforeAll(async () => {
  target = await startPostgres();
  adminRole = new URL(target.url).username;
  admin = new Client({ connectionString: target.url });
  await admin.connect();
  await admin.query("CREATE DATABASE dopusk");
  const lockUrl = new URL(urlFor("dopusk_conn"));
  lockUrl.pathname = "/dopusk";
  yandexMdbLockUrl = lockUrl.href;
  await admin.query(`
    CREATE TABLE example (value integer);
    CREATE ROLE app_ro NOLOGIN;
    GRANT SELECT ON example TO app_ro;
    CREATE ROLE outside_role NOLOGIN;
    CREATE ROLE reports_ro NOLOGIN;
    CREATE ROLE rds_iam NOLOGIN;
    CREATE ROLE dopusk_conn LOGIN CREATEROLE PASSWORD '${FIXTURE_PASSWORD}';
    GRANT app_ro, outside_role, reports_ro, rds_iam TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
    GRANT pg_signal_backend TO dopusk_conn WITH INHERIT TRUE, SET FALSE;
    CREATE ROLE existing_user LOGIN;
    CREATE ROLE protected_user LOGIN;
    CREATE ROLE privileged_user LOGIN CREATEDB;
    CREATE ROLE team_group NOLOGIN;
    CREATE ROLE other_group NOLOGIN;
    GRANT app_ro TO team_group;
  `);
  connector = createConnector();
});

afterAll(async () => {
  try {
    await admin?.end();
  } finally {
    await target?.stop();
  }
});

let nextContractId = 0;
runConnectorContract(
  async () => {
    const id = ++nextContractId;
    const object = `contract_role_${id}`;
    const externalId = `contract_user_${id}`;
    await admin.query(`
    CREATE ROLE ${object} NOLOGIN;
    GRANT ${object} TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
    CREATE ROLE ${externalId} LOGIN;
  `);
    return {
      connector: createConnector({ roles: [object] }),
      ref: { object },
      account: { externalId },
      missingRef: { object: "unlisted_role" },
      missingAccount: { externalId: "missing_account" },
    };
  },
  { unlistedObjectReason: "role_missing", paginated: false },
);

async function directGrantors(group: string, member: string): Promise<string[]> {
  const { rows } = await admin.query<{ grantor: string }>(
    `SELECT grantor.rolname AS grantor
     FROM pg_auth_members m
     JOIN pg_roles target ON target.oid = m.roleid
     JOIN pg_roles member ON member.oid = m.member
     JOIN pg_roles grantor ON grantor.oid = m.grantor
     WHERE target.rolname = $1 AND member.rolname = $2
     ORDER BY grantor.rolname`,
    [group, member],
  );
  return rows.map(({ grantor }) => grantor);
}

async function canSignIn(name: string): Promise<boolean | undefined> {
  const { rows } = await admin.query<{ rolcanlogin: boolean }>(
    "SELECT rolcanlogin FROM pg_roles WHERE rolname = $1",
    [name],
  );
  return rows[0]?.rolcanlogin;
}

async function sessionCount(name: string): Promise<number | null> {
  const sessions = await admin.query("SELECT pid FROM pg_stat_activity WHERE usename = $1", [name]);
  return sessions.rowCount;
}

test("reports the server version and snapshots only configured groups and their direct members", async () => {
  expect(connector.describe().externalRef.safeParse({ object: "outside_role" }).success).toBe(
    false,
  );
  expect((await connector.check()).version).toMatch(/^18\.6\b/);
  const objects = await connector.listObjects();
  expect(
    objects.filter(({ kind }) => kind === "group").map(({ externalId }) => externalId),
  ).toEqual(["app_ro"]);
  expect(objects).toContainEqual({
    kind: "account",
    externalId: "dopusk_conn",
    name: "dopusk_conn",
    attrs: { login: "dopusk_conn", canLogin: true, managed: false, tokenAccount: true },
  });
  expect(objects).toContainEqual({
    kind: "account",
    externalId: "team_group",
    name: "team_group",
    attrs: { login: "team_group", canLogin: false, managed: false },
  });
  expect(await connector.listMembers(role.object)).toContainEqual({
    account: { externalId: "team_group", login: "team_group" },
    attrs: { grantor: adminRole, canLogin: false },
  });
});

test("connection check finds missing, unsafe and unadministrable roles and warns on write access", async () => {
  await admin.query(`
    CREATE ROLE app_write NOLOGIN;
    GRANT UPDATE (value) ON example TO app_write;
    GRANT app_write TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
    CREATE ROLE unsafe_middle NOLOGIN;
    GRANT pg_write_all_data TO unsafe_middle;
    CREATE ROLE unsafe_outer NOLOGIN;
    GRANT unsafe_middle TO unsafe_outer;
    GRANT unsafe_outer TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
    CREATE ROLE unadministrable NOLOGIN;
    CREATE ROLE login_group LOGIN;
  `);
  const checked = createConnector({
    roles: ["app_write", "unsafe_outer", "unadministrable", "login_group", "missing_group"],
  });
  expect(await checked.check()).toMatchObject({
    error: { code: "system_denied" },
    missingPermissions: ["postgres_group_role", "postgres_role_admin_option"],
    warnings: ["postgres_role_writable"],
  });
  for (const name of ["unsafe_outer", "login_group", "missing_group"]) {
    expect((await createConnector({ roles: [name] }).check()).missingPermissions).toContain(
      "postgres_group_role",
    );
  }
  await expect(
    checked.grant(account("existing_user"), { object: "unsafe_outer" }),
  ).rejects.toMatchObject(permanent("system_denied"));
  expect(await directGrantors("unsafe_outer", "existing_user")).toEqual([]);
});

test.each(["INHERIT", "SET"])(
  "reports a connector that can use the access role via %s",
  async (option) => {
    await admin.query(`GRANT app_ro TO dopusk_conn WITH ${option} TRUE`);
    try {
      expect((await connector.check()).missingPermissions).toContain("postgres_role_isolation");
      await expect(connector.grant(account("existing_user"), role)).rejects.toMatchObject(
        permanent("system_denied"),
      );
      expect(await directGrantors(role.object, "existing_user")).toEqual([]);
    } finally {
      await admin.query("GRANT app_ro TO dopusk_conn WITH INHERIT FALSE, SET FALSE");
    }
  },
);

test("maps rejected credentials to the shared credential error and omits the connection URL", async () => {
  const rejected = createConnector({}, urlFor("dopusk_conn", "invalid-fixture"));
  await expect(rejected.check()).rejects.toBeInstanceOf(ConnectorSecretRejectedError);
  await expect(rejected.listObjects()).rejects.toMatchObject({
    ...permanent("system_denied"),
    message: "PostgreSQL rejected the connection credentials (28P01)",
  });
});

test("creates one lowercase passwordless role and grants membership without ADMIN or SET", async () => {
  const [{ account: created, result }, repeat] = await Promise.all([
    connector.ensureAccount(person("Personal.User")),
    connector.ensureAccount(person("personal.user")),
  ]);
  expect(created).toEqual({ externalId: "personal.user", login: "personal.user" });
  expect(repeat.account).toEqual(created);
  expect([result, repeat.result].sort()).toEqual(["already", "changed"]);
  const { rows } = await admin.query(
    `SELECT rolcanlogin, rolpassword IS NULL AS passwordless,
            shobj_description(oid, 'pg_authid') AS marker
     FROM pg_authid WHERE rolname = $1`,
    [created.externalId],
  );
  expect(rows).toEqual([{ rolcanlogin: true, passwordless: true, marker: "managed by dopusk" }]);
  await connector.grant(created, role);
  expect(await connector.listMembers(role.object)).toContainEqual({
    account: created,
    attrs: { grantor: "dopusk_conn", canLogin: true },
  });
  const membership = await admin.query<{
    admin_option: boolean;
    inherit_option: boolean;
    set_option: boolean;
  }>(
    `SELECT m.admin_option, m.inherit_option, m.set_option
     FROM pg_auth_members m
     JOIN pg_roles r ON r.oid = m.roleid
     JOIN pg_roles member ON member.oid = m.member
     WHERE r.rolname = $1 AND member.rolname = $2`,
    [role.object, created.externalId],
  );
  expect(membership.rows).toEqual([
    { admin_option: false, inherit_option: true, set_option: false },
  ]);
  await connector.revoke(created, role);
  expect(await canSignIn(created.externalId)).toBe(true);
});

test("rejects out-of-scope grants and revocations even when the connector has SQL permission", async () => {
  const outside = { object: "outside_role" };
  await expect(connector.grant(account("existing_user"), outside)).rejects.toMatchObject(
    permanent("role_missing"),
  );
  expect(await directGrantors(outside.object, "existing_user")).toEqual([]);
  const service = new Client({ connectionString: urlFor("dopusk_conn") });
  await service.connect();
  try {
    await service.query("GRANT outside_role TO existing_user");
    await expect(connector.revoke(account("existing_user"), outside)).rejects.toMatchObject(
      permanent("role_missing"),
    );
    expect(await directGrantors(outside.object, "existing_user")).toEqual(["dopusk_conn"]);
  } finally {
    await service.end();
  }
});

test("rejects protected and privileged accounts, NOLOGIN groups and malformed names", async () => {
  const protectedNames = ["protected_user", "privileged_user", "dopusk_conn"];
  for (const name of protectedNames) {
    const before = await directGrantors(role.object, name);
    await expect(connector.grant(account(name), role)).rejects.toMatchObject(
      permanent("protected_account"),
    );
    await expect(connector.disableAccount(account(name))).rejects.toMatchObject(
      permanent("protected_account"),
    );
    expect(await directGrantors(role.object, name)).toEqual(before);
  }
  const { rows } = await admin.query<{ rolcanlogin: boolean }>(
    "SELECT rolcanlogin FROM pg_roles WHERE rolname = ANY($1::name[])",
    [protectedNames],
  );
  expect(rows).toEqual(protectedNames.map(() => ({ rolcanlogin: true })));
  await expect(connector.grant(account("other_group"), role)).rejects.toMatchObject(
    permanent("protected_account"),
  );
  expect(await directGrantors(role.object, "other_group")).toEqual([]);
  const invalid = "invalid name";
  await expect(connector.ensureAccount(person(invalid))).rejects.toMatchObject(
    permanent("unknown"),
  );
  await expect(connector.grant(account(invalid), role)).rejects.toMatchObject(permanent("unknown"));
  expect((await admin.query("SELECT FROM pg_roles WHERE rolname = $1", [invalid])).rowCount).toBe(
    0,
  );
});

test("keeps an unmarked name collision untouched unless adoption is enabled", async () => {
  await expect(connector.ensureAccount(person("Existing_User"))).rejects.toMatchObject(
    permanent("protected_account"),
  );
  const adopting = createConnector({ adoptExisting: true });
  await expect(adopting.ensureAccount(person("Existing_User"))).resolves.toEqual({
    result: "already",
    account: { externalId: "existing_user", login: "existing_user" },
  });
  const { rows } = await admin.query(
    "SELECT rolcanlogin, shobj_description(oid, 'pg_authid') AS marker FROM pg_roles WHERE rolname = 'existing_user'",
  );
  expect(rows).toEqual([{ rolcanlogin: true, marker: null }]);
});

test("revocation commits removal of the connector's grant and reports any remaining grantor", async () => {
  const { account: member } = await connector.ensureAccount(person("shared_user"));
  await connector.grant(member, role);
  await admin.query("GRANT app_ro TO shared_user");
  expect(await directGrantors(role.object, member.externalId)).toEqual(
    ["dopusk_conn", adminRole].sort(),
  );
  const remaining = {
    ...permanent("system_denied"),
    message: expect.stringContaining(`outside dopusk by ${adminRole}`),
  };
  await expect(connector.revoke(member, role)).rejects.toMatchObject(remaining);
  expect(await directGrantors(role.object, member.externalId)).toEqual([adminRole]);
  await expect(connector.revoke(member, role)).rejects.toMatchObject(remaining);
  await expect(connector.grant(member, role)).resolves.toEqual({ result: "already" });
  expect(await directGrantors(role.object, member.externalId)).toEqual([adminRole]);
});

test("revokes its own grants after an account becomes privileged or protected", async () => {
  const { account: privileged } = await connector.ensureAccount(person("promoted_user"));
  const { account: protectedMember } = await connector.ensureAccount(person("newly_protected"));
  await connector.grant(privileged, role);
  await connector.grant(protectedMember, role);
  await admin.query("ALTER ROLE promoted_user CREATEDB");
  const protecting = createConnector({ protectedAccounts: [protectedMember.externalId] });

  await expect(connector.revoke(privileged, role)).resolves.toEqual({ result: "changed" });
  await expect(protecting.revoke(protectedMember, role)).resolves.toEqual({ result: "changed" });
  expect(await directGrantors(role.object, privileged.externalId)).toEqual([]);
  expect(await directGrantors(role.object, protectedMember.externalId)).toEqual([]);
});

test("JIT enables sign-in on grant and ends sessions at the last revoke while retaining authentication roles", async () => {
  const jit = createConnector({
    accounts: "jit",
    roles: [role.object, reportsRole.object],
    accountRoles: ["rds_iam"],
  });
  const name = "jit_user";
  const { account: member } = await jit.ensureAccount(person(name));
  expect(await canSignIn(name)).toBe(false);
  expect(await directGrantors("rds_iam", name)).toEqual(["dopusk_conn"]);
  expect(
    (await jit.listObjects())
      .filter(({ kind }) => kind === "group")
      .map(({ externalId }) => externalId),
  ).toEqual([role.object, reportsRole.object]);
  expect(jit.describe().externalRef.safeParse({ object: "rds_iam" }).success).toBe(false);
  await expect(jit.grant(member, role)).resolves.toEqual({ result: "changed" });
  expect(await canSignIn(name)).toBe(true);
  await expect(jit.grant(member, role)).resolves.toEqual({ result: "already" });
  await jit.grant(member, reportsRole);

  await admin.query(`ALTER ROLE jit_user PASSWORD '${FIXTURE_PASSWORD}'`);
  const session = new Client({ connectionString: urlFor(name) });
  session.on("error", () => {});
  try {
    await session.connect();
    expect(await sessionCount(name)).toBe(1);
    await expect(jit.revoke(member, role)).resolves.toEqual({ result: "changed" });
    expect(await canSignIn(name)).toBe(true);
    expect(await sessionCount(name)).toBe(1);

    await expect(jit.revoke(member, reportsRole)).resolves.toEqual({ result: "changed" });
    expect(await canSignIn(name)).toBe(false);
    expect(await sessionCount(name)).toBe(0);
    expect(await directGrantors(role.object, name)).toEqual([]);
    expect(await directGrantors(reportsRole.object, name)).toEqual([]);
    expect(await directGrantors("rds_iam", name)).toEqual(["dopusk_conn"]);
    await expect(jit.revoke(member, reportsRole)).resolves.toEqual({ result: "already" });
    await expect(jit.grant(member, role)).resolves.toEqual({ result: "changed" });
    expect(await canSignIn(name)).toBe(true);
    await jit.revoke(member, role);
  } finally {
    await session.end();
  }
});

test("refuses to create an account if an authentication role cannot be assigned safely", async () => {
  const invalid = createConnector({ accounts: "jit", accountRoles: ["app_ro_typo"] });
  expect((await invalid.check()).missingPermissions).toContain("postgres_group_role");
  await expect(invalid.ensureAccount(person("jit_auth_misconfigured"))).rejects.toMatchObject(
    permanent("role_missing"),
  );
  expect(await canSignIn("jit_auth_misconfigured")).toBeUndefined();
  expect(() => createConnector({ accountRoles: ["app_ro"] })).toThrow();
});

test("JIT retains sign-in while an outside grantor still grants the role", async () => {
  const jit = createConnector({ accounts: "jit" });
  const name = "jit_outside_user";
  const { account: member } = await jit.ensureAccount(person(name));
  await jit.grant(member, role);
  await admin.query("GRANT app_ro TO jit_outside_user");
  await expect(jit.revoke(member, role)).rejects.toMatchObject(permanent("system_denied"));
  expect(await directGrantors(role.object, name)).toEqual([adminRole]);
  expect(await canSignIn(name)).toBe(true);
  await admin.query("REVOKE app_ro FROM jit_outside_user");
  await expect(jit.revoke(member, role)).resolves.toEqual({ result: "changed" });
  expect(await canSignIn(name)).toBe(false);
});

test("JIT revoke reports outside-only memberships in other access roles until they are removed", async () => {
  const jit = createConnector({ accounts: "jit", roles: [role.object, reportsRole.object] });
  const name = "jit_other_grantor";
  const { account: member } = await jit.ensureAccount(person(name));
  await jit.grant(member, role);
  await admin.query("GRANT reports_ro TO jit_other_grantor");

  await expect(jit.revoke(member, role)).rejects.toMatchObject({
    ...permanent("system_denied"),
    message: expect.stringContaining(`${adminRole} (reports_ro)`),
  });
  expect(await directGrantors(role.object, name)).toEqual([]);
  expect(await directGrantors(reportsRole.object, name)).toEqual([adminRole]);
  expect(await canSignIn(name)).toBe(true);

  await admin.query("REVOKE reports_ro FROM jit_other_grantor");
  await expect(jit.revoke(member, role)).resolves.toEqual({ result: "changed" });
  expect(await canSignIn(name)).toBe(false);
});

test("JIT revoke retry completes after an administrator disables the protected account and ends its sessions", async () => {
  const jit = createConnector({ accounts: "jit" });
  const name = "jit_protected_login";
  const { account: member } = await jit.ensureAccount(person(name));
  await jit.grant(member, role);
  await admin.query(`ALTER ROLE jit_protected_login PASSWORD '${FIXTURE_PASSWORD}'`);
  const protecting = createConnector({ accounts: "jit", protectedAccounts: [name] });
  const session = new Client({ connectionString: urlFor(name) });
  session.on("error", () => {});
  try {
    await session.connect();
    await expect(protecting.revoke(member, role)).rejects.toMatchObject(
      permanent("protected_account"),
    );
    expect(await directGrantors(role.object, name)).toEqual([]);
    expect(await canSignIn(name)).toBe(true);

    await admin.query("ALTER ROLE jit_protected_login NOLOGIN");
    await expect(protecting.revoke(member, role)).rejects.toMatchObject(
      permanent("protected_account"),
    );
    expect(await sessionCount(name)).toBe(1);
    await admin.query(
      "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE usename = $1",
      [name],
    );
    await expect(protecting.revoke(member, role)).resolves.toEqual({ result: "already" });
    expect(await sessionCount(name)).toBe(0);
  } finally {
    await session.end();
  }
});

test("JIT adoption refuses a group with members and accepts a prepared account", async () => {
  await admin.query(`
    CREATE ROLE jit_external_group NOLOGIN;
    CREATE ROLE jit_external_member NOLOGIN;
    CREATE ROLE jit_prepared_user NOLOGIN;
    GRANT jit_external_group, jit_prepared_user TO dopusk_conn
      WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
    GRANT jit_external_group TO jit_external_member;
  `);
  const adopting = createConnector({ accounts: "jit", adoptExisting: true });

  await expect(adopting.ensureAccount(person("jit_external_group"))).rejects.toMatchObject(
    permanent("protected_account"),
  );
  await expect(adopting.grant(account("jit_external_group"), role)).rejects.toMatchObject(
    permanent("protected_account"),
  );
  expect(await directGrantors(role.object, "jit_external_group")).toEqual([]);
  expect(await canSignIn("jit_external_group")).toBe(false);

  const adopted = await adopting.ensureAccount(person("jit_prepared_user"));
  expect(adopted.result).toBe("already");
  await expect(adopting.grant(adopted.account, role)).resolves.toEqual({ result: "changed" });
  expect(await canSignIn("jit_prepared_user")).toBe(true);
  await expect(adopting.revoke(adopted.account, role)).resolves.toEqual({ result: "changed" });
  expect(await canSignIn("jit_prepared_user")).toBe(false);
});

test("JIT retry ends a session after a revoke committed but signaling failed", async () => {
  const jit = createConnector({ accounts: "jit" });
  const name = "jit_retry_user";
  const { account: member } = await jit.ensureAccount(person(name));
  await jit.grant(member, role);
  await admin.query(`ALTER ROLE jit_retry_user PASSWORD '${FIXTURE_PASSWORD}'`);
  const session = new Client({ connectionString: urlFor(name) });
  session.on("error", () => {});
  try {
    await session.connect();
    await admin.query("REVOKE pg_signal_backend FROM dopusk_conn");
    try {
      await expect(jit.revoke(member, role)).rejects.toMatchObject(permanent("system_denied"));
      expect(await directGrantors(role.object, name)).toEqual([]);
      expect(await canSignIn(name)).toBe(false);
      expect(await sessionCount(name)).toBe(1);
    } finally {
      await admin.query("GRANT pg_signal_backend TO dopusk_conn WITH INHERIT TRUE, SET FALSE");
    }
    await expect(jit.revoke(member, role)).resolves.toEqual({ result: "already" });
    expect(await sessionCount(name)).toBe(0);
  } finally {
    await session.end();
  }
});

async function waitForObservation(check: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return true;
    await Bun.sleep(10);
  }
  return false;
}

function waitForAdvisoryLockWaiters(expected: number): Promise<boolean> {
  return waitForObservation(async () => {
    const { rows } = await admin.query<{ waiting: number }>(
      `SELECT count(*)::integer AS waiting
       FROM pg_locks l
       JOIN pg_stat_activity s ON s.pid = l.pid
       WHERE l.locktype = 'advisory' AND NOT l.granted AND s.usename = 'dopusk_conn'`,
    );
    return rows[0]?.waiting === expected;
  });
}

test("concurrent JIT grant and revoke serialize per account and preserve sign-in", async () => {
  const connection = { accounts: "jit", roles: [role.object, reportsRole.object] };
  const revoker = createConnector(connection);
  const granter = createConnector(connection);
  const name = "jit_concurrent";
  const { account: member } = await granter.ensureAccount(person(name));
  await granter.grant(member, role);

  const key = "hashtextextended('dopusk:postgres:' || $1, 0)";
  await admin.query(`SELECT pg_advisory_lock(${key})`, [name]);
  const operations = Promise.allSettled([
    revoker.revoke(member, role),
    granter.grant(member, reportsRole),
  ]);
  let waited: boolean;
  try {
    waited = await waitForAdvisoryLockWaiters(2);
  } finally {
    await admin.query(`SELECT pg_advisory_unlock(${key})`, [name]);
  }
  expect(await operations).toEqual([
    { status: "fulfilled", value: { result: "changed" } },
    { status: "fulfilled", value: { result: "changed" } },
  ]);
  expect(waited).toBe(true);
  expect(await directGrantors(role.object, name)).toEqual([]);
  expect(await directGrantors(reportsRole.object, name)).toEqual(["dopusk_conn"]);
  expect(await canSignIn(name)).toBe(true);
  await granter.revoke(member, reportsRole);
});

test("JIT grant waits for session termination after the last revoke commits", async () => {
  const connection = { accounts: "jit", roles: [role.object, reportsRole.object] };
  const revoker = createConnector(connection);
  const granter = createConnector(connection);
  const name = "jit_terminating_session";
  const { account: member } = await granter.ensureAccount(person(name));
  await granter.grant(member, role);
  await admin.query(`ALTER ROLE jit_terminating_session PASSWORD '${FIXTURE_PASSWORD}'`);
  const session = new Client({ connectionString: urlFor(name) });
  session.on("error", () => {});

  try {
    await session.connect();
    const { rows } = await session.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const pid = rows[0]?.pid;
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) {
      throw new Error("Missing test PostgreSQL backend PID");
    }

    // Pause this test container's backend so termination waits for SIGCONT.
    const signalBackend = (signal: "STOP" | "CONT") =>
      target.exec(["sh", "-c", 'kill "-$1" "$2"', "sh", signal, String(pid)]);
    expect((await signalBackend("STOP")).exitCode).toBe(0);
    const revocation = Promise.allSettled([revoker.revoke(member, role)]);
    let operations: Promise<PromiseSettledResult<MutationResult>[]> = revocation;
    try {
      const terminating = await waitForObservation(async () => {
        const { rows } = await admin.query<{ active: boolean }>(
          `SELECT EXISTS (
             SELECT FROM pg_stat_activity
             WHERE usename = 'dopusk_conn' AND state = 'active'
               AND query LIKE '%pg_terminate_backend%'
           ) AS active`,
        );
        return rows[0]?.active === true;
      });
      expect(terminating).toBe(true);
      expect(await canSignIn(name)).toBe(false);
      expect(await sessionCount(name)).toBe(1);

      const grant = Promise.allSettled([granter.grant(member, reportsRole)]);
      operations = Promise.all([revocation, grant]).then((outcomes) => outcomes.flat());
      expect(await waitForAdvisoryLockWaiters(1)).toBe(true);
      expect(await canSignIn(name)).toBe(false);
      expect(await directGrantors(reportsRole.object, name)).toEqual([]);
    } finally {
      const resumed = await signalBackend("CONT");
      await operations;
      expect(resumed.exitCode).toBe(0);
    }

    expect(await operations).toEqual([
      { status: "fulfilled", value: { result: "changed" } },
      { status: "fulfilled", value: { result: "changed" } },
    ]);
    expect(await sessionCount(name)).toBe(0);
    expect(await canSignIn(name)).toBe(true);
    expect(await directGrantors(reportsRole.object, name)).toEqual(["dopusk_conn"]);
  } finally {
    await session.end();
  }
});

test.each(["LOGIN", "NOLOGIN"])(
  "disable terminates active sessions starting from %s",
  async (initial) => {
    const name = initial === "LOGIN" ? "session_user" : "disabled_session_user";
    const { account: member } = await connector.ensureAccount(person(name));
    await admin.query(`ALTER ROLE "${name}" PASSWORD '${FIXTURE_PASSWORD}'`);
    const session = new Client({ connectionString: urlFor(name) });
    session.on("error", () => {});
    try {
      await session.connect();
      expect(await sessionCount(name)).toBe(1);
      if (initial === "NOLOGIN") await admin.query(`ALTER ROLE "${name}" NOLOGIN`);
      await expect(connector.disableAccount(member)).resolves.toEqual({
        result: initial === "LOGIN" ? "changed" : "already",
      });
      expect(await sessionCount(name)).toBe(0);
      await expect(connector.disableAccount(member)).resolves.toEqual({ result: "already" });
      expect(await canSignIn(name)).toBe(false);
      expect(await connector.listObjects()).toContainEqual({
        kind: "account",
        externalId: name,
        name,
        attrs: { login: name, canLogin: false, managed: true },
      });
    } finally {
      await session.end();
    }
  },
);

test("AWS RDS IAM auth authenticates with SigV4 token, refreshes across clock advance, and validates rds_iam", async () => {
  const clock = new ManualClock(new Date("2026-12-08T09:00:00.000Z"));
  const accessKeyId = "AKIAIOSFODNN7EXAMPLE";
  const secretAccessKey = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
  const iamRoleName = "dopusk_iam_conn";
  const targetUrl = new URL(target.url);
  targetUrl.username = iamRoleName;
  targetUrl.password = "";

  const tokenAt = (at: Date) =>
    buildRdsIamAuthToken({
      hostname: targetUrl.hostname,
      port: Number(targetUrl.port || "5432"),
      region: "us-east-1",
      username: iamRoleName,
      accessKeyId,
      secretAccessKey,
      now: at,
    });

  await admin.query(`
    CREATE ROLE ${iamRoleName} LOGIN CREATEROLE PASSWORD '${tokenAt(clock.now())}';
    GRANT app_ro TO ${iamRoleName} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
    GRANT rds_iam TO ${iamRoleName} WITH ADMIN TRUE, INHERIT TRUE, SET FALSE;
    GRANT pg_signal_backend TO ${iamRoleName} WITH INHERIT TRUE, SET FALSE;
  `);

  const iamConnector = createPostgresConnector(
    {
      connection: {
        accounts: "jit",
        roles: [role.object],
        accountRoles: ["rds_iam"],
        auth: { provider: "aws_rds_iam", region: "us-east-1" },
      },
      secrets: {
        urlEnv: targetUrl.href,
        awsAccessKeyIdEnv: accessKeyId,
        awsSecretAccessKeyEnv: secretAccessKey,
      },
    },
    { clock },
  );

  try {
    expect(await iamConnector.check()).toMatchObject({
      reachable: true,
      missingPermissions: [],
      warnings: [],
    });

    const { account: member } = await iamConnector.ensureAccount(person("rds_iam_user"));
    expect(await directGrantors("rds_iam", member.externalId)).toEqual([iamRoleName]);

    // Advance past the 14m refresh margin and rotate the database password to the refreshed token.
    clock.advanceBy(14 * 60_000);
    await admin.query(`ALTER ROLE ${iamRoleName} PASSWORD '${tokenAt(clock.now())}'`);

    const freshConnector = createPostgresConnector(
      {
        connection: {
          accounts: "jit",
          roles: [role.object],
          accountRoles: ["rds_iam"],
          auth: { provider: "aws_rds_iam", region: "us-east-1" },
        },
        secrets: {
          urlEnv: targetUrl.href,
          awsAccessKeyIdEnv: accessKeyId,
          awsSecretAccessKeyEnv: secretAccessKey,
        },
      },
      { clock },
    );
    await expect(freshConnector.grant(member, role)).resolves.toEqual({ result: "changed" });
    await expect(freshConnector.revoke(member, role)).resolves.toEqual({ result: "changed" });
    expect(await directGrantors("rds_iam", member.externalId)).toEqual([iamRoleName]);
  } finally {
    await admin.query("DROP OWNED BY rds_iam_user").catch(() => {});
    await admin.query("DROP ROLE IF EXISTS rds_iam_user").catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${iamRoleName}`).catch(() => {});
  }
});

interface StubMdbUserRecord {
  name: string;
  login: boolean;
  grants: string[];
  permissions: Array<{ databaseName: string }>;
  authMethod?: string;
  connLimit?: string;
}

function createYandexMdbStub(options: {
  readonly clusterId: string;
  readonly clock: ManualClock;
  readonly initialUsers?: readonly StubMdbUserRecord[];
}) {
  const users = new Map<string, StubMdbUserRecord>();
  for (const user of options.initialUsers ?? []) {
    users.set(user.name, {
      name: user.name,
      login: user.login,
      grants: [...user.grants],
      permissions: user.permissions.map((p) => ({ ...p })),
      ...(user.authMethod ? { authMethod: user.authMethod } : {}),
    });
  }
  let opSeq = 0;
  const pendingOps = new Map<string, number>();
  const failedOps = new Map<string, { code: number; message: string }>();
  let failMode: null | "401" | "403" | "404" | "503" = null;
  let createFailure: null | "budget_http" | "budget_operation" | "invalid" = null;

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetchImpl = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";

    if (url.endsWith("/iam/v1/tokens") && method === "POST") {
      return json({
        iamToken: "t1.stub-yandex-iam-token",
        expiresAt: new Date(options.clock.now().getTime() + 3600_000).toISOString(),
      });
    }

    if (failMode === "401") return json({ message: "unauthorized" }, 401);
    if (failMode === "403") return json({ message: "forbidden" }, 403);
    if (failMode === "404") return json({ message: "not found" }, 404);
    if (failMode === "503") return json({ message: "unavailable" }, 503);

    const opMatch = /\/operations\/([^/?]+)$/.exec(url);
    if (opMatch && method === "GET") {
      const id = decodeURIComponent(opMatch[1] ?? "");
      const failure = failedOps.get(id);
      if (failure) return json({ id, done: true, error: failure });
      const remaining = (pendingOps.get(id) ?? 0) - 1;
      pendingOps.set(id, remaining);
      return json({ id, done: remaining <= 0 });
    }

    const clusterPrefix = `/managed-postgresql/v1/clusters/${encodeURIComponent(options.clusterId)}`;
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === clusterPrefix && method === "GET") {
      return json({ id: options.clusterId, name: "test-mdb", status: "RUNNING" });
    }

    if (parsedUrl.pathname === `${clusterPrefix}/users` && method === "GET") {
      return json({ users: [...users.values()] });
    }

    if (parsedUrl.pathname === `${clusterPrefix}/users` && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        userSpec?: {
          name: string;
          login?: boolean;
          grants?: string[];
          permissions?: Array<{ databaseName: string }>;
          authMethod?: string;
          connLimit?: string;
        };
      };
      const spec = body.userSpec;
      if (!spec?.name) return json({ message: "missing name" }, 400);
      if (users.has(spec.name)) return json({ message: "exists" }, 409);
      const opId = `op-${++opSeq}`;
      if (createFailure === "budget_http") {
        return json(
          {
            code: 400,
            message: "max_connections is less than sum of users connection limit",
          },
          400,
        );
      }
      if (createFailure === "invalid") {
        return json({ code: 400, message: "conn_limit must be greater than or equal to 10" }, 400);
      }
      if (createFailure === "budget_operation") {
        failedOps.set(opId, { code: 8, message: "max_connections conn_limit is too high" });
        return json({ id: opId, done: false });
      }
      users.set(spec.name, {
        name: spec.name,
        login: spec.login ?? true,
        grants: [...(spec.grants ?? [])],
        permissions: (spec.permissions ?? []).map((p) => ({ ...p })),
        authMethod: spec.authMethod ?? "AUTH_METHOD_IAM",
        ...(spec.connLimit !== undefined ? { connLimit: spec.connLimit } : {}),
      });
      pendingOps.set(opId, 1);
      return json({ id: opId, done: false });
    }

    const userPrefix = `${clusterPrefix}/users/`;
    if (parsedUrl.pathname.startsWith(userPrefix)) {
      const name = decodeURIComponent(parsedUrl.pathname.slice(userPrefix.length));
      if (method === "GET") {
        const user = users.get(name);
        return user ? json(user) : json({ message: "not found" }, 404);
      }
      if (method === "PATCH") {
        const user = users.get(name);
        if (!user) return json({ message: "not found" }, 404);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          updateMask?: string;
          login?: boolean;
          grants?: string[];
          permissions?: Array<{ databaseName: string }>;
          connLimit?: string;
        };
        const fields = new Set((body.updateMask ?? "").split(",").filter(Boolean));
        if (fields.has("login") && typeof body.login === "boolean") user.login = body.login;
        if (fields.has("grants") && Array.isArray(body.grants)) user.grants = [...body.grants];
        if (fields.has("permissions") && Array.isArray(body.permissions)) {
          user.permissions = body.permissions.map((p) => ({ ...p }));
        }
        if (fields.has("connLimit")) user.connLimit = body.connLimit;
        const opId = `op-${++opSeq}`;
        pendingOps.set(opId, 1);
        return json({ id: opId, done: false });
      }
    }

    return json({ message: `unhandled ${method} ${url}` }, 404);
  };

  return {
    users,
    fetch: fetchImpl,
    setFailMode: (next: typeof failMode) => {
      failMode = next;
    },
    setCreateFailure: (next: typeof createFailure) => {
      createFailure = next;
    },
  };
}

describe("Yandex Managed PostgreSQL provider mode", () => {
  const clusterId = "c9qtestcluster123456";
  const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));
  const yandexConnRole = "dopusk_yandex_conn";
  let dbName: string;
  let saKeyJson: string;
  let stub: ReturnType<typeof createYandexMdbStub>;

  beforeAll(async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    saKeyJson = JSON.stringify({
      id: "aje11111111111111111",
      service_account_id: "aje22222222222222222",
      private_key: privateKey,
    });
    dbName = decodeURIComponent(new URL(target.url).pathname.slice(1));

    await admin.query(`
      CREATE ROLE mdb_admin NOLOGIN;
      CREATE ROLE ${yandexConnRole} LOGIN PASSWORD '${FIXTURE_PASSWORD}';
      GRANT pg_signal_backend TO ${yandexConnRole} WITH INHERIT TRUE, SET FALSE;
      CREATE ROLE yandex_session_user LOGIN PASSWORD '${FIXTURE_PASSWORD}';
      CREATE ROLE yandex_jit_user LOGIN PASSWORD '${FIXTURE_PASSWORD}';
    `);

    stub = createYandexMdbStub({
      clusterId,
      clock,
      initialUsers: [
        {
          name: "mdb_existing_pw",
          login: true,
          grants: [],
          permissions: [{ databaseName: dbName }],
          authMethod: "AUTH_METHOD_PASSWORD",
        },
        {
          name: "mdb_admin_user",
          login: true,
          grants: ["mdb_admin"],
          permissions: [{ databaseName: dbName }],
          authMethod: "AUTH_METHOD_IAM",
        },
        {
          name: "mdb_write_all_user",
          login: true,
          grants: ["mdb_write_all_data"],
          permissions: [{ databaseName: dbName }],
          authMethod: "AUTH_METHOD_IAM",
        },
        {
          name: "mdb_repl_user",
          login: true,
          grants: ["mdb_replication"],
          permissions: [{ databaseName: dbName }],
          authMethod: "AUTH_METHOD_IAM",
        },
        {
          name: "yandex_session_user",
          login: true,
          grants: [],
          permissions: [{ databaseName: dbName }],
          authMethod: "AUTH_METHOD_IAM",
        },
        {
          name: "yandex_jit_user",
          login: false,
          grants: [],
          permissions: [{ databaseName: dbName }],
          authMethod: "AUTH_METHOD_IAM",
        },
      ],
    });
  });

  afterAll(async () => {
    await admin.query("DROP ROLE IF EXISTS yandex_session_user").catch(() => {});
    await admin.query("DROP ROLE IF EXISTS yandex_jit_user").catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${yandexConnRole}`).catch(() => {});
    await admin.query("DROP ROLE IF EXISTS mdb_admin").catch(() => {});
  });

  const makeYandexConnector = (connectionOverrides: Record<string, unknown> = {}) =>
    createPostgresConnector(
      {
        connection: {
          accounts: "personal",
          roles: [role.object, reportsRole.object],
          protectedAccounts: ["protected_user"],
          auth: { provider: "yandex_mdb", clusterId },
          ...connectionOverrides,
        },
        secrets: {
          urlEnv: urlFor(yandexConnRole),
          yandexSaKeyJsonEnv: saKeyJson,
        },
      },
      {
        clock,
        fetch: stub.fetch,
        yandexMdbLockUrl,
        yandexMdb: { pollIntervalMs: 1, sleep: async () => {} },
      },
    );

  test("detects mdb_admin and manages personal grants via the provider", async () => {
    // Plain PostgreSQL connector detects mdb_admin and requires the provider connector.
    const plainCheck = await connector.check();
    expect(plainCheck).toMatchObject({
      reachable: true,
      error: { code: "system_denied" },
    });
    expect(plainCheck.missingPermissions).toContain("postgres_sql_role_management");
    expect(plainCheck.warnings).toContain("postgres_provider_connector_required");
    await expect(connector.grant(account("existing_user"), role)).rejects.toMatchObject(
      permanent("system_denied"),
    );

    // Yandex MDB mode succeeds without CREATEROLE or ADMIN OPTION even with mdb_admin present.
    const personalConnector = makeYandexConnector();
    expect(personalConnector.describe().capabilities).toEqual([
      "ensureAccount",
      "disableAccount",
      "enableAccount",
    ]);
    expect(await personalConnector.check()).toMatchObject({
      reachable: true,
      missingPermissions: [],
      warnings: [],
    });

    const aliceId = "7AjeAliceSubject";
    const created = await personalConnector.ensureAccount(iamPerson(aliceId));
    expect(created).toEqual({
      result: "changed",
      account: { externalId: aliceId, login: aliceId },
    });
    expect(stub.users.get(aliceId)).toEqual({
      name: aliceId,
      login: true,
      grants: [],
      permissions: [{ databaseName: dbName }],
      authMethod: "AUTH_METHOD_IAM",
      connLimit: "10",
    });
    await expect(personalConnector.ensureAccount(iamPerson(aliceId))).resolves.toEqual({
      result: "already",
      account: { externalId: aliceId, login: aliceId },
    });

    expect(await personalConnector.listObjects()).toContainEqual({
      kind: "account",
      externalId: aliceId,
      name: aliceId,
      attrs: { login: aliceId, canLogin: true, managed: true },
    });

    await expect(personalConnector.grant(created.account, role)).resolves.toEqual({
      result: "changed",
    });
    await expect(personalConnector.grant(created.account, role)).resolves.toEqual({
      result: "already",
    });
    expect(await personalConnector.listMembers(role.object)).toContainEqual({
      account: created.account,
      attrs: { grantor: "yandex_mdb", canLogin: true },
    });
    await expect(personalConnector.revoke(created.account, role)).resolves.toEqual({
      result: "changed",
    });
    await expect(personalConnector.revoke(created.account, role)).resolves.toEqual({
      result: "already",
    });
    expect(
      (await personalConnector.listMembers(role.object)).some(
        (m) => m.account.externalId === aliceId,
      ),
    ).toBe(false);
    expect(stub.users.get(aliceId)?.connLimit).toBe("10");
  });

  test("refuses protected users, unlisted roles and invalid IAM subjects", async () => {
    const personalConnector = makeYandexConnector();
    await expect(personalConnector.grant(account("mdb_admin_user"), role)).rejects.toMatchObject(
      permanent("protected_account"),
    );
    await expect(personalConnector.disableAccount(account("mdb_admin_user"))).rejects.toMatchObject(
      permanent("protected_account"),
    );
    await expect(
      personalConnector.grant(account("mdb_write_all_user"), role),
    ).rejects.toMatchObject(permanent("protected_account"));
    await expect(personalConnector.disableAccount(account("mdb_repl_user"))).rejects.toMatchObject(
      permanent("protected_account"),
    );
    await expect(
      personalConnector.enableAccount?.(account("protected_user")),
    ).rejects.toMatchObject(permanent("protected_account"));
    await expect(
      personalConnector.enableAccount?.(account("mdb_admin_user")),
    ).rejects.toMatchObject(permanent("protected_account"));
    await expect(
      personalConnector.enableAccount?.(account("mdb_write_all_user")),
    ).rejects.toMatchObject(permanent("protected_account"));
    await expect(personalConnector.enableAccount?.(account("mdb_repl_user"))).rejects.toMatchObject(
      permanent("protected_account"),
    );
    await expect(
      personalConnector.enableAccount?.(account("missing_mdb_user")),
    ).rejects.toMatchObject(permanent("account_missing"));
    await expect(
      personalConnector.grant(account("yandex_session_user"), { object: "outside_role" }),
    ).rejects.toMatchObject(permanent("role_missing"));
    const adoptingConnector = makeYandexConnector({ adoptExisting: true });
    await expect(
      adoptingConnector.ensureAccount(iamPerson("mdb_existing_pw")),
    ).rejects.toMatchObject(permanent("yandex_mdb_iam_subject_conflict"));
    for (const rejected of [
      () => adoptingConnector.grant(account("mdb_existing_pw"), role),
      () => adoptingConnector.enableAccount?.(account("mdb_existing_pw")),
    ]) {
      await expect(rejected()).rejects.toMatchObject(permanent("yandex_mdb_auth_method_mismatch"));
    }
    await expect(personalConnector.ensureAccount(person("yandex.noid"))).rejects.toMatchObject(
      permanent("yandex_mdb_iam_subject_missing"),
    );
    expect(stub.users.has("yandex.noid")).toBe(false);
  });

  test("disables and restores personal sign-in and terminates SQL sessions", async () => {
    const personalConnector = makeYandexConnector();
    const personalSession = new Client({ connectionString: urlFor("yandex_session_user") });
    personalSession.on("error", () => {});
    try {
      await personalSession.connect();
      expect(await sessionCount("yandex_session_user")).toBe(1);
      await expect(
        personalConnector.disableAccount(account("yandex_session_user")),
      ).resolves.toEqual({ result: "changed" });
      expect(stub.users.get("yandex_session_user")?.login).toBe(false);
      expect(await sessionCount("yandex_session_user")).toBe(0);
      await expect(
        personalConnector.disableAccount(account("yandex_session_user")),
      ).resolves.toEqual({ result: "already" });
      await expect(
        personalConnector.enableAccount?.(account("yandex_session_user")),
      ).resolves.toEqual({ result: "changed" });
      expect(stub.users.get("yandex_session_user")?.login).toBe(true);
      await expect(
        personalConnector.enableAccount?.(account("yandex_session_user")),
      ).resolves.toEqual({ result: "already" });
    } finally {
      await personalSession.end();
    }
    expect(stub.users.get("yandex_session_user")?.connLimit).toBeUndefined();
  });

  test("enables JIT sign-in on grant and terminates sessions at last revoke", async () => {
    const jitConnector = makeYandexConnector({ accounts: "jit" });
    expect(jitConnector.describe().capabilities).toEqual(["ensureAccount", "disableAccount"]);
    expect(jitConnector.enableAccount).toBeUndefined();

    const jitCreated = await jitConnector.ensureAccount(iamPerson("AjeJitSubject"));
    expect(jitCreated.result).toBe("changed");
    expect(stub.users.get("AjeJitSubject")?.login).toBe(false);

    const jitMember = account("yandex_jit_user");
    await expect(jitConnector.grant(jitMember, role)).resolves.toEqual({ result: "changed" });
    expect(stub.users.get("yandex_jit_user")?.login).toBe(true);
    await expect(jitConnector.grant(jitMember, reportsRole)).resolves.toEqual({
      result: "changed",
    });

    const jitSession = new Client({ connectionString: urlFor("yandex_jit_user") });
    jitSession.on("error", () => {});
    try {
      await jitSession.connect();
      expect(await sessionCount("yandex_jit_user")).toBe(1);
      await expect(jitConnector.revoke(jitMember, role)).resolves.toEqual({ result: "changed" });
      expect(stub.users.get("yandex_jit_user")?.login).toBe(true);
      expect(await sessionCount("yandex_jit_user")).toBe(1);

      await expect(jitConnector.revoke(jitMember, reportsRole)).resolves.toEqual({
        result: "changed",
      });
      expect(stub.users.get("yandex_jit_user")?.login).toBe(false);
      expect(await sessionCount("yandex_jit_user")).toBe(0);
    } finally {
      await jitSession.end();
    }

    expect(stub.users.get("AjeJitSubject")?.connLimit).toBe("10");
  });

  test("sets connLimit on creation and reports a connection budget failure", async () => {
    const personalConnector = makeYandexConnector();
    const jitConnector = makeYandexConnector({ accounts: "jit" });
    const limitedConnector = makeYandexConnector({
      auth: { provider: "yandex_mdb", clusterId, connLimit: 25 },
    });
    const limitedId = "AjeLimitedSubject";
    const limited = account(limitedId);
    await expect(limitedConnector.ensureAccount(iamPerson(limitedId))).resolves.toEqual({
      result: "changed",
      account: { externalId: limitedId, login: limitedId },
    });
    expect(stub.users.get(limitedId)?.connLimit).toBe("25");
    await expect(personalConnector.ensureAccount(iamPerson(limitedId))).resolves.toEqual({
      result: "already",
      account: { externalId: limitedId, login: limitedId },
    });
    await expect(personalConnector.grant(limited, role)).resolves.toEqual({ result: "changed" });
    await expect(personalConnector.disableAccount(limited)).resolves.toEqual({ result: "changed" });
    await expect(personalConnector.enableAccount?.(limited)).resolves.toEqual({
      result: "changed",
    });
    await expect(personalConnector.revoke(limited, role)).resolves.toEqual({ result: "changed" });
    expect(stub.users.get(limitedId)?.connLimit).toBe("25");

    // An exhausted connection budget fails user creation with its own reason; other failures keep theirs.
    stub.setCreateFailure("budget_http");
    await expect(
      personalConnector.ensureAccount(iamPerson("AjeBudgetSubject")),
    ).rejects.toMatchObject(permanent("yandex_mdb_connection_budget_exceeded"));
    stub.setCreateFailure("budget_operation");
    await expect(jitConnector.ensureAccount(iamPerson("AjeBudgetSubject"))).rejects.toMatchObject(
      permanent("yandex_mdb_connection_budget_exceeded"),
    );
    stub.setCreateFailure("invalid");
    await expect(
      personalConnector.ensureAccount(iamPerson("AjeBudgetSubject")),
    ).rejects.toMatchObject(permanent("system_denied"));
    expect(stub.users.has("AjeBudgetSubject")).toBe(false);
  });

  test("maps API failures during the connection check", async () => {
    const personalConnector = makeYandexConnector();
    stub.setFailMode("401");
    expect(await personalConnector.check()).toMatchObject({
      reachable: true,
      missingPermissions: ["authentication"],
      warnings: ["credentials_rejected"],
      error: { code: "system_denied" },
      credentialsRejected: true,
    });

    stub.setFailMode("403");
    expect(await personalConnector.check()).toMatchObject({
      reachable: true,
      missingPermissions: ["users_manage"],
      warnings: ["response_forbidden"],
      error: { code: "system_denied" },
    });

    stub.setFailMode("404");
    expect(await personalConnector.check()).toMatchObject({
      reachable: false,
      missingPermissions: ["api"],
      warnings: ["unexpected_response"],
      error: { code: "system_unavailable" },
    });

    stub.setFailMode("503");
    expect(await personalConnector.check()).toMatchObject({
      reachable: false,
      missingPermissions: [],
      warnings: ["no_response"],
      error: { code: "system_unavailable" },
    });
  });
});

test("Yandex MDB federation mode reactivates the federated user before a grant enables access", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const saKeyJson = JSON.stringify({
    id: "aje11111111111111111",
    service_account_id: "aje22222222222222222",
    private_key: privateKey,
  });
  const clusterId = "c9qtestcluster123456";
  const federationId = "dpgtestfederation12345";
  const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));
  const yandexConnRole = "dopusk_yandex_fed_conn";
  const dbName = decodeURIComponent(new URL(target.url).pathname.slice(1));
  const federatedId = "ajeFederationSubject1";
  const legacyId = "ajeLegacySubject9";
  const plainId = "ajePlainSubject2";
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

  await admin.query(`
    CREATE ROLE ${yandexConnRole} LOGIN PASSWORD '${FIXTURE_PASSWORD}';
    GRANT pg_signal_backend TO ${yandexConnRole} WITH INHERIT TRUE, SET FALSE;
  `);

  const stub = createYandexMdbStub({
    clusterId,
    clock,
    initialUsers: [federatedId, legacyId, plainId].map((name) => ({
      name,
      login: name === plainId,
      grants: [],
      permissions: [{ databaseName: dbName }],
      authMethod: "AUTH_METHOD_IAM",
    })),
  });
  // The organization API knows the federated user (suspended) and nobody else from the cluster.
  const federated = [{ id: federatedId, nameId: "keycloak-user-1", active: false }];
  const mutations: string[] = [];
  const federationUrl = `${DEFAULT_YANDEX_ORGANIZATION_ENDPOINT}/organization-manager/v1/saml/federations/${federationId}`;
  const fetchImpl: YandexFetch = async (url, init) => {
    const method = init?.method ?? "GET";
    if (url.startsWith(`${federationUrl}:`)) {
      const action = url.slice(federationUrl.length + 1).split("?")[0] ?? "";
      if (action === "listUserAccounts") {
        return json({
          userAccounts: federated.map(({ id, nameId }) => ({
            id,
            samlUserAccount: { federationId, nameId },
          })),
        });
      }
      if (action === "reactivateUserAccounts") {
        mutations.push(action);
        const { subjectIds } = JSON.parse(String(init?.body ?? "{}")) as { subjectIds: string[] };
        const reactivated: string[] = [];
        for (const id of subjectIds) {
          const user = federated.find((candidate) => candidate.id === id);
          if (user && !user.active) {
            user.active = true;
            reactivated.push(id);
          }
        }
        return json({
          id: `fed-op-${mutations.length}`,
          done: true,
          response: { subjectIds: reactivated },
        });
      }
    }
    if (method === "PATCH") mutations.push(`PATCH ${new URL(url).pathname.split("/").at(-1)}`);
    return stub.fetch(url, init);
  };

  const makeConnector = (auth: Record<string, unknown>) =>
    createPostgresConnector(
      {
        connection: {
          accounts: "jit",
          roles: [role.object],
          auth: { provider: "yandex_mdb", clusterId, ...auth },
        },
        secrets: { urlEnv: urlFor(yandexConnRole), yandexSaKeyJsonEnv: saKeyJson },
      },
      {
        clock,
        fetch: fetchImpl,
        yandexMdbLockUrl,
        yandexMdb: { pollIntervalMs: 1, sleep: async () => {} },
      },
    );

  try {
    const federationConnector = makeConnector({ federationId });
    expect(federationConnector.describe().iamSubjectFromFederation).toBe(true);

    // A suspended federated user is reactivated before the grant enables sign-in.
    await expect(federationConnector.grant(account(federatedId), role)).resolves.toEqual({
      result: "changed",
    });
    expect(mutations).toEqual(["reactivateUserAccounts", `PATCH ${federatedId}`]);
    expect(federated[0]?.active).toBe(true);
    expect(stub.users.get(federatedId)).toMatchObject({ login: true, grants: ["app_ro"] });

    // A repeated grant changes nothing and does not touch the federated user.
    await expect(federationConnector.grant(account(federatedId), role)).resolves.toEqual({
      result: "already",
    });
    expect(mutations).toHaveLength(2);

    // An ID that is not a user of the federation never gets access enabled.
    await expect(federationConnector.grant(account(legacyId), role)).rejects.toMatchObject(
      permanent("yandex_mdb_iam_subject_conflict"),
    );
    expect(mutations.filter((entry) => entry.startsWith("PATCH "))).toEqual([
      `PATCH ${federatedId}`,
    ]);
    expect(stub.users.get(legacyId)).toMatchObject({ login: false, grants: [] });

    // Without a federationId no call reaches the organization API.
    mutations.length = 0;
    const plainConnector = makeConnector({});
    expect(plainConnector.describe().iamSubjectFromFederation).toBeUndefined();
    await expect(plainConnector.grant(account(plainId), role)).resolves.toEqual({
      result: "changed",
    });
    expect(mutations).toEqual([`PATCH ${plainId}`]);
    await expect(plainConnector.reactivateFederatedUser(plainId)).rejects.toMatchObject(
      permanent("system_denied"),
    );
  } finally {
    await admin.query(`DROP ROLE IF EXISTS ${yandexConnRole}`).catch(() => {});
  }
});
