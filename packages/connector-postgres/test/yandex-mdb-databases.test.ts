import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ManualClock, startPostgres } from "@dopusk/testing";
import { Client } from "pg";
import { createPostgresConnector } from "../src/index";
import { postgresConnectionSchema } from "../src/schema";
import type { YandexMdbUpdateUserPatch, YandexMdbUser } from "../src/yandex-mdb";

const clusterId = "c9qtestcluster123456";
const usersPath = `/managed-postgresql/v1/clusters/${clusterId}/users`;
const group = { object: "app_ro" };
const person = { login: "example.user", fullName: "Example User", iamSubjectId: "AjeExampleUser" };
const account = { externalId: person.iamSubjectId };
const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));

const permissions = (databases: readonly string[]) =>
  databases.map((databaseName) => ({ databaseName }));

function existingUser(databases: string[]): YandexMdbUser {
  return {
    name: account.externalId,
    login: true,
    grants: [group.object],
    permissions: permissions(databases),
    authMethod: "AUTH_METHOD_IAM",
  };
}

describe("Yandex Managed PostgreSQL database configuration", () => {
  test.each([
    ["empty list", [], ["auth", "databases"], "Expected at least one database name"],
    ["duplicate name", ["a", "a"], ["auth", "databases"], "Database names must be unique"],
    ...["", "a.b", "a\n", "a".repeat(64)].map(
      (name) =>
        [
          `invalid name ${JSON.stringify(name)}`,
          [name],
          ["auth", "databases", 0],
          "Expected 1 to 63 Latin letters, digits, underscores, or hyphens",
        ] as const,
    ),
    ...["postgres", "template0", "template1"].map(
      (name) =>
        [
          `reserved name ${name}`,
          [name],
          ["auth", "databases", 0],
          "Database name is reserved by Yandex Managed PostgreSQL",
        ] as const,
    ),
  ])("rejects %s during configuration parsing", (_name, databases, path, message) => {
    const parsed = postgresConnectionSchema.safeParse({
      roles: [group.object],
      auth: { provider: "yandex_mdb", clusterId, databases },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual([expect.objectContaining({ path, message })]);
  });
});

describe("Yandex Managed PostgreSQL database permissions", () => {
  let target: Awaited<ReturnType<typeof startPostgres>>;
  let urlEnv: string;
  let yandexMdbLockUrl: string;
  let saKeyJson: string;

  beforeAll(async () => {
    target = await startPostgres();
    const admin = new Client({ connectionString: target.url });
    try {
      await admin.connect();
      await admin.query("CREATE DATABASE dopusk");
      await admin.query(`
        CREATE ROLE app_ro NOLOGIN;
        CREATE ROLE dopusk_conn LOGIN PASSWORD 'connector-fixture';
        GRANT pg_signal_backend TO dopusk_conn;
      `);
    } finally {
      await admin.end();
    }
    const url = new URL(target.url);
    url.username = "dopusk_conn";
    url.password = "connector-fixture";
    urlEnv = url.href;
    url.pathname = "/dopusk";
    yandexMdbLockUrl = url.href;
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    saKeyJson = JSON.stringify({
      id: "aje11111111111111111",
      service_account_id: "aje22222222222222222",
      private_key: privateKey,
    });
  });

  afterAll(async () => {
    await target?.stop();
  });

  function fixture(
    databases?: readonly string[],
    options: {
      user?: YandexMdbUser;
      patchStatus?: number;
      accounts?: "jit";
      federationId?: string;
    } = {},
  ) {
    const creates: unknown[] = [];
    const patches: unknown[] = [];
    const reactivations: unknown[] = [];
    let user = options.user;
    const connect = (configuredDatabases?: readonly string[]) =>
      createPostgresConnector(
        {
          connection: {
            accounts: options.accounts ?? "personal",
            roles: [group.object],
            auth: {
              provider: "yandex_mdb",
              clusterId,
              ...(options.federationId && { federationId: options.federationId }),
              ...(configuredDatabases && { databases: configuredDatabases }),
            },
          },
          secrets: { urlEnv, yandexSaKeyJsonEnv: saKeyJson },
        },
        {
          clock,
          yandexMdbLockUrl,
          fetch: async (url, init) => {
            const path = new URL(url).pathname;
            if (path === "/iam/v1/tokens" && init?.method === "POST") {
              return Response.json({
                iamToken: "t1.stub-yandex-iam-token",
                expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
              });
            }
            if (
              path ===
                `/organization-manager/v1/saml/federations/${options.federationId}:reactivateUserAccounts` &&
              init?.method === "POST"
            ) {
              reactivations.push(JSON.parse(String(init.body)));
              return Response.json({
                id: "reactivate-user",
                done: true,
                response: { subjectIds: [account.externalId] },
              });
            }
            if (path === usersPath && init?.method === "POST") {
              creates.push(JSON.parse(String(init.body)));
              return Response.json({ id: "create-user", done: true });
            }
            if (path === `${usersPath}/${account.externalId}`) {
              if (!user) return Response.json({ message: "not found" }, { status: 404 });
              if (init?.method === "GET") return Response.json(user);
              if (init?.method === "PATCH") {
                const patch = JSON.parse(String(init.body)) as YandexMdbUpdateUserPatch & {
                  updateMask: string;
                };
                patches.push(patch);
                if (options.patchStatus) {
                  return Response.json(
                    { message: "update rejected" },
                    { status: options.patchStatus },
                  );
                }
                const fields = patch.updateMask.split(",");
                user = {
                  ...user,
                  login: fields.includes("login") ? (patch.login ?? true) : user.login,
                  grants: fields.includes("grants") ? (patch.grants ?? []) : user.grants,
                  permissions: fields.includes("permissions")
                    ? (patch.permissions ?? [])
                    : user.permissions,
                };
                return Response.json({ id: "update-user", done: true });
              }
            }
            throw new Error(`Unexpected request: ${init?.method} ${path}`);
          },
        },
      );
    return {
      connector: connect(databases),
      connect,
      creates,
      patches,
      reactivations,
      get user() {
        return user;
      },
    };
  }

  test("creates an IAM user with exactly the configured databases", async () => {
    const { connector, creates } = fixture(["a", "b", "c"]);
    expect(await connector.ensureAccount(person)).toMatchObject({ result: "changed" });
    expect(creates).toEqual([
      { userSpec: expect.objectContaining({ permissions: permissions(["a", "b", "c"]) }) },
    ]);
  });

  test("defaults new IAM users to the database in the connection URL", async () => {
    const { connector, creates } = fixture();
    const database = decodeURIComponent(new URL(urlEnv).pathname.slice(1));
    expect(await connector.ensureAccount(person)).toMatchObject({ result: "changed" });
    expect(creates).toEqual([
      { userSpec: expect.objectContaining({ permissions: permissions([database]) }) },
    ]);
  });

  const operations = {
    ensureAccount: (connector: ReturnType<typeof createPostgresConnector>) =>
      connector.ensureAccount(person),
    grant: (connector: ReturnType<typeof createPostgresConnector>) =>
      connector.grant(account, group),
  };

  for (const [name, run] of Object.entries(operations)) {
    test(`${name} preserves database permissions when databases is omitted`, async () => {
      const database = decodeURIComponent(new URL(urlEnv).pathname.slice(1));
      const { connector, patches } = fixture(undefined, {
        user: existingUser([database, "added_by_admin"]),
      });
      expect(await run(connector)).toMatchObject({ result: "already" });
      expect(patches).toEqual([]);
    });

    test(`${name} leaves privileged and password accounts untouched`, async () => {
      const privileged = fixture(["a", "b"], {
        user: { ...existingUser(["a"]), grants: ["mdb_admin"] },
      });
      const password = fixture(["a", "b"], {
        user: { ...existingUser(["a"]), authMethod: "AUTH_METHOD_PASSWORD" },
      });
      await expect(run(privileged.connector)).rejects.toMatchObject({
        reason: "protected_account",
      });
      await expect(run(password.connector)).rejects.toMatchObject({
        reason:
          name === "grant" ? "yandex_mdb_auth_method_mismatch" : "yandex_mdb_iam_subject_conflict",
      });
      expect(privileged.patches).toEqual([]);
      expect(password.patches).toEqual([]);
    });
  }

  test("ensureAccount returns already for an existing user missing a configured database", async () => {
    const { connector, patches } = fixture(["a", "b"], { user: existingUser(["a"]) });
    expect(await connector.ensureAccount(person)).toMatchObject({ result: "already", account });
    expect(patches).toEqual([]);
  });

  test.each([
    ["omitted", undefined],
    ["already permitted", ["a"]],
  ] as const)("grant only patches grants when databases are %s", async (_name, databases) => {
    const { connector, patches } = fixture(databases, {
      user: { ...existingUser(["a", "added_by_admin"]), grants: [] },
    });
    expect(await connector.grant(account, group)).toEqual({ result: "changed" });
    expect(patches).toEqual([{ updateMask: "grants", grants: [group.object] }]);
  });

  test("grant adds missing databases and preserves other permissions across retries", async () => {
    const stub = fixture(["a", "b"], { user: existingUser(["a", "x"]) });
    expect(await stub.connector.grant(account, group)).toEqual({ result: "changed" });
    expect(await stub.connector.grant(account, group)).toEqual({ result: "already" });
    expect(stub.patches).toEqual([{ updateMask: "permissions", permissions: expect.any(Array) }]);
    expect(new Set(stub.user?.permissions.map(({ databaseName }) => databaseName))).toEqual(
      new Set(["a", "b", "x"]),
    );
  });

  test("grant returns already when the user has all configured databases in any order", async () => {
    const { connector, patches } = fixture(["a", "b"], { user: existingUser(["b", "a", "x"]) });
    expect(await connector.grant(account, group)).toEqual({ result: "already" });
    expect(patches).toEqual([]);
  });

  test("grant updates only database permissions without reactivating a federated user", async () => {
    const { connector, patches, reactivations } = fixture(["a", "b"], {
      user: existingUser(["a"]),
      federationId: "federation-test",
    });
    expect(await connector.grant(account, group)).toEqual({ result: "changed" });
    expect(patches).toEqual([{ updateMask: "permissions", permissions: permissions(["a", "b"]) }]);
    expect(reactivations).toEqual([]);
  });

  test("grants from two systems on one cluster accumulate database permissions", async () => {
    const stub = fixture(["app"], { user: existingUser([]) });
    const biConnector = stub.connect(["bi"]);
    expect(await stub.connector.grant(account, group)).toEqual({ result: "changed" });
    expect(await biConnector.grant(account, group)).toEqual({ result: "changed" });
    expect(new Set(stub.user?.permissions.map(({ databaseName }) => databaseName))).toEqual(
      new Set(["app", "bi"]),
    );
    expect(await stub.connector.grant(account, group)).toEqual({ result: "already" });
    expect(stub.patches).toHaveLength(2);
  });

  test.each([
    [503, "retryable", "system_unavailable"],
    [400, "permanent", "system_denied"],
  ])("grant reports HTTP %i from a permissions update", async (patchStatus, kind, reason) => {
    const user = existingUser(["a"]);
    const stub = fixture(["a", "b"], { user, patchStatus });
    await expect(stub.connector.grant(account, group)).rejects.toMatchObject({ kind, reason });
    expect(stub.patches).toHaveLength(1);
    expect(stub.user).toEqual(user);
  });

  test("grants JIT access and updates database permissions in a single request", async () => {
    const { connector, patches } = fixture(["a", "b"], {
      accounts: "jit",
      user: { ...existingUser(["a"]), login: false, grants: [] },
    });
    expect(await connector.grant(account, group)).toEqual({ result: "changed" });
    expect(await connector.grant(account, group)).toEqual({ result: "already" });
    expect(patches).toEqual([
      {
        updateMask: "login,grants,permissions",
        login: true,
        grants: [group.object],
        permissions: permissions(["a", "b"]),
      },
    ]);
  });
});
