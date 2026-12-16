import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ManualClock, startPostgres } from "@dopusk/testing";
import { Client } from "pg";
import { createPostgresConnector } from "../src/index";

const clusterId = "c9qtestcluster123456";
const usersPath = `/managed-postgresql/v1/clusters/${clusterId}/users`;
const group = { object: "app_ro" };
const person = { login: "example.user", fullName: "Example User", iamSubjectId: "AjeExampleUser" };
const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));

const permissions = (databases: readonly string[]) =>
  databases.map((databaseName) => ({ databaseName }));

describe("Yandex Managed PostgreSQL database permissions", () => {
  let target: Awaited<ReturnType<typeof startPostgres>>;
  let urlEnv: string;
  let saKeyJson: string;

  beforeAll(async () => {
    target = await startPostgres();
    const admin = new Client({ connectionString: target.url });
    try {
      await admin.connect();
      await admin.query(`
        CREATE ROLE app_ro NOLOGIN;
        CREATE ROLE dopusk_conn LOGIN PASSWORD 'connector-fixture';
      `);
    } finally {
      await admin.end();
    }
    const url = new URL(target.url);
    url.username = "dopusk_conn";
    url.password = "connector-fixture";
    urlEnv = url.href;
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

  function fixture(databases?: string[]) {
    const creates: unknown[] = [];
    const connector = createPostgresConnector(
      {
        connection: {
          roles: [group.object],
          auth: { provider: "yandex_mdb", clusterId, ...(databases && { databases }) },
        },
        secrets: { urlEnv, yandexSaKeyJsonEnv: saKeyJson },
      },
      {
        clock,
        fetch: async (url, init) => {
          const path = new URL(url).pathname;
          if (path === "/iam/v1/tokens" && init?.method === "POST") {
            return Response.json({
              iamToken: "t1.stub-yandex-iam-token",
              expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
            });
          }
          if (path === `${usersPath}/${person.iamSubjectId}` && init?.method === "GET") {
            return Response.json({ message: "not found" }, { status: 404 });
          }
          if (path === usersPath && init?.method === "POST") {
            creates.push(JSON.parse(String(init.body)));
            return Response.json({ id: "create-user", done: true });
          }
          throw new Error(`Unexpected request: ${init?.method} ${path}`);
        },
      },
    );
    return { connector, creates };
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
});
