import { describe, expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { type ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { ManualClock } from "@dopusk/testing";
import { createPostgresConnector } from "../src/index";
import {
  buildRdsIamAuthToken,
  createRdsIamTokenProvider,
  MissingAwsIamCredentialsError,
  RDS_IAM_TOKEN_EXPIRES_SECONDS,
} from "../src/rds-iam";
import {
  createPostgresConnectorSchema,
  POSTGRES_CONNECTOR_SCHEMA,
  parseRdsEndpoint,
  postgresConnectionSchema,
} from "../src/schema";

const TEST_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const TEST_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const TEST_SESSION_TOKEN = "FwoGZXIvYXdzEBYaDExampleSessionToken+=/!*()";

function buildPgPasswordRejectFrame(sqlState: "28P01" | "28000", message: string): Buffer {
  const fields = Buffer.concat([
    Buffer.from(`SERROR\0`, "utf8"),
    Buffer.from(`VERROR\0`, "utf8"),
    Buffer.from(`C${sqlState}\0`, "utf8"),
    Buffer.from(`M${message}\0`, "utf8"),
    Buffer.from([0]),
  ]);
  const frame = Buffer.alloc(1 + 4 + fields.length);
  frame.write("E", 0, "ascii");
  frame.writeInt32BE(4 + fields.length, 1);
  fields.copy(frame, 5);
  return frame;
}

function buildPgAuthCleartextFrame(): Buffer {
  const frame = Buffer.alloc(9);
  frame.write("R", 0, "ascii");
  frame.writeInt32BE(8, 1);
  frame.writeInt32BE(3, 5);
  return frame;
}

async function withMockPgAuthServer(
  sqlState: "28P01" | "28000",
  run: (port: number, capturedPasswords: string[]) => Promise<void>,
): Promise<void> {
  const capturedPasswords: string[] = [];
  const server = createServer((socket: Socket) => {
    let stage: "startup" | "password" = "startup";
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      buffer = Buffer.concat([buffer, bytes]);
      if (stage === "startup") {
        if (buffer.length < 4) return;
        const len = buffer.readInt32BE(0);
        if (buffer.length < len) return;
        buffer = buffer.subarray(len);
        stage = "password";
        socket.write(buildPgAuthCleartextFrame());
      }
      if (stage === "password") {
        if (buffer.length < 5 || buffer[0] !== 0x70) return;
        const len = buffer.readInt32BE(1);
        if (buffer.length < 1 + len) return;
        const password = buffer.subarray(5, 1 + len - 1).toString("utf8");
        capturedPasswords.push(password);
        socket.end(
          buildPgPasswordRejectFrame(
            sqlState,
            `authentication failed for user with secret ${password}`,
          ),
        );
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Expected TCP address");
  }
  try {
    await run(address.port, capturedPasswords);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("buildRdsIamAuthToken", () => {
  test("produces canonical AWS SigV4 presigned rds-db:connect token without session token", () => {
    const token = buildRdsIamAuthToken({
      hostname: "Prod-DB.123456789012.us-east-1.rds.amazonaws.com",
      port: 5432,
      region: "us-east-1",
      username: "dopusk_conn",
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      now: new Date("2026-12-08T09:46:26.789Z"),
    });

    const host = "prod-db.123456789012.us-east-1.rds.amazonaws.com:5432";
    const expectedQuery = [
      "Action=connect",
      "DBUser=dopusk_conn",
      "X-Amz-Algorithm=AWS4-HMAC-SHA256",
      "X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261208%2Fus-east-1%2Frds-db%2Faws4_request",
      "X-Amz-Date=20261208T094626Z",
      `X-Amz-Expires=${RDS_IAM_TOKEN_EXPIRES_SECONDS}`,
      "X-Amz-SignedHeaders=host",
    ].join("&");
    // Reference vector verified against botocore rds.generate_db_auth_token.
    const expectedSignature = "d2324756f22890173decfbb698f79726a8c0c8833a492ceb9e07c21f5e67cfa8";

    expect(token).toBe(`${host}/?${expectedQuery}&X-Amz-Signature=${expectedSignature}`);
    expect(token.startsWith("https://")).toBe(false);
  });

  test("includes RFC 3986 encoded X-Amz-Security-Token in canonical alphabetical order", () => {
    const token = buildRdsIamAuthToken({
      hostname: "db.us-west-2.rds.amazonaws.com",
      port: 5433,
      region: "us-west-2",
      username: "svc!user",
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      sessionToken: TEST_SESSION_TOKEN,
      now: new Date("2026-12-08T09:46:26.000Z"),
    });

    const host = "db.us-west-2.rds.amazonaws.com:5433";
    const encodedSession = "FwoGZXIvYXdzEBYaDExampleSessionToken%2B%3D%2F%21%2A%28%29";
    const expectedQuery = [
      "Action=connect",
      "DBUser=svc%21user",
      "X-Amz-Algorithm=AWS4-HMAC-SHA256",
      "X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261208%2Fus-west-2%2Frds-db%2Faws4_request",
      "X-Amz-Date=20261208T094626Z",
      "X-Amz-Expires=900",
      `X-Amz-Security-Token=${encodedSession}`,
      "X-Amz-SignedHeaders=host",
    ].join("&");
    // Reference vector verified against botocore rds.generate_db_auth_token.
    const expectedSignature = "9e71583310e8bc4464ade28a5bdf774df453ad7cfc45a5fc831751e6a725765c";

    expect(token).toBe(`${host}/?${expectedQuery}&X-Amz-Signature=${expectedSignature}`);
  });

  test("rejects whitespace-only secretAccessKey", () => {
    expect(() =>
      buildRdsIamAuthToken({
        hostname: "db.us-east-1.rds.amazonaws.com",
        port: 5432,
        region: "us-east-1",
        username: "dopusk_conn",
        accessKeyId: TEST_ACCESS_KEY_ID,
        secretAccessKey: "   \t\n  ",
        now: new Date("2026-12-08T09:46:26.000Z"),
      }),
    ).toThrow(MissingAwsIamCredentialsError);
  });
});

describe("createRdsIamTokenProvider", () => {
  test("caches token and refreshes before 15m expiry as injected Clock advances", async () => {
    const clock = new ManualClock(new Date("2026-12-08T09:00:00.000Z"));
    const provider = createRdsIamTokenProvider({
      hostname: "db.us-east-1.rds.amazonaws.com",
      port: 5432,
      region: "us-east-1",
      username: "dopusk_conn",
      accessKeyId: TEST_ACCESS_KEY_ID,
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      clock,
    });

    const first = await provider.getToken();
    clock.advanceBy(13 * 60_000 + 59_000);
    expect(await provider.getToken()).toBe(first);

    clock.advanceBy(1_000);
    const refreshed = await provider.getToken();
    expect(refreshed).not.toBe(first);
    expect(refreshed).toContain("X-Amz-Date=20261208T091400Z");

    provider.invalidate();
    clock.advanceBy(5_000);
    const afterInvalidate = await provider.getToken();
    expect(afterInvalidate).not.toBe(refreshed);
    expect(afterInvalidate).toContain("X-Amz-Date=20261208T091405Z");
    expect(provider.scrubbedSecrets()).toContain(first);
    expect(provider.scrubbedSecrets()).toContain(refreshed);
    expect(provider.scrubbedSecrets()).toContain(afterInvalidate);
  });
});

describe("postgresConnectionSchema and secretKeys", () => {
  test("keeps plain PostgreSQL schema unchanged and enforces AWS RDS IAM fields fail-closed", () => {
    expect(POSTGRES_CONNECTOR_SCHEMA.secretKeys).toEqual(["urlEnv"]);
    expect(POSTGRES_CONNECTOR_SCHEMA.optionalSecretKeys).toBeUndefined();

    const plain = createPostgresConnectorSchema({ roles: ["app_ro"] });
    expect(plain.secretKeys).toEqual(["urlEnv"]);
    expect(plain.optionalSecretKeys).toBeUndefined();

    const iamConnection = {
      roles: ["app_ro"],
      accountRoles: ["rds_iam"],
      auth: {
        provider: "aws_rds_iam",
        region: "us-east-1",
        endpoint: "db.us-east-1.rds.amazonaws.com:5432",
      },
    };
    expect(postgresConnectionSchema.safeParse(iamConnection).success).toBe(true);

    const iamSchema = createPostgresConnectorSchema(iamConnection);
    expect(iamSchema.secretKeys).toEqual(["urlEnv", "awsAccessKeyIdEnv", "awsSecretAccessKeyEnv"]);
    expect(iamSchema.optionalSecretKeys).toEqual(["awsSessionTokenEnv"]);

    const invalidAuthConfigs = [
      { roles: ["app_ro"], auth: { provider: "aws_rds_iam" } },
      { roles: ["app_ro"], auth: { provider: "aws_rds_iam", region: "INVALID" } },
      {
        roles: ["app_ro"],
        auth: { provider: "aws_rds_iam", region: "us-east-1", endpoint: "https://db.example.com" },
      },
      {
        roles: ["app_ro"],
        auth: { provider: "aws_rds_iam", region: "us-east-1", endpoint: "db.example.com:" },
      },
      {
        roles: ["app_ro"],
        auth: { provider: "aws_rds_iam", region: "us-east-1", endpoint: "db.example.com:70000" },
      },
      {
        roles: ["app_ro"],
        auth: {
          provider: "aws_rds_iam",
          region: "us-east-1",
          endpoint: "db.example.com%2f..:5432",
        },
      },
      {
        roles: ["app_ro"],
        auth: { provider: "aws_rds_iam", region: "us-east-1", endpoint: "db..example.com:5432" },
      },
      {
        roles: ["app_ro"],
        auth: { provider: "aws_rds_iam", region: "us-east-1", endpoint: "-bad.example.com" },
      },
      {
        roles: ["app_ro"],
        auth: { provider: "aws_rds_iam", region: "us-east-1", endpoint: "bad-.example.com" },
      },
      { roles: ["app_ro"], auth: { provider: "unknown_provider", region: "us-east-1" } },
    ];
    for (const invalid of invalidAuthConfigs) {
      expect(postgresConnectionSchema.safeParse(invalid).success).toBe(false);
    }

    expect(parseRdsEndpoint("db.us-east-1.rds.amazonaws.com")).toEqual({
      hostname: "db.us-east-1.rds.amazonaws.com",
    });
    expect(parseRdsEndpoint("127.0.0.1:5432")).toEqual({ hostname: "127.0.0.1", port: 5432 });
    expect(parseRdsEndpoint("[::1]:5432")).toEqual({ hostname: "[::1]", port: 5432 });
    expect(parseRdsEndpoint("db.example.com%2f..:5432")).toBeNull();
    expect(parseRdsEndpoint("db_host.example.com:5432")).toBeNull();
  });
});

describe("PostgreSQL AWS RDS IAM wire authentication and error handling", () => {
  test.each(["28P01", "28000"] as const)(
    "sends SigV4 token as password, emits credentials_rejected on %s, and scrubs secrets",
    async (sqlState) => {
      await withMockPgAuthServer(sqlState, async (port, capturedPasswords) => {
        const clock = new ManualClock(new Date("2026-12-08T09:46:26.000Z"));
        const urlEnv = `postgresql://dopusk_conn@127.0.0.1:${port}/app`;
        const connector = createPostgresConnector(
          {
            connection: {
              roles: ["app_ro"],
              accountRoles: ["rds_iam"],
              auth: {
                provider: "aws_rds_iam",
                region: "us-west-2",
                endpoint: "custom-rds.us-west-2.rds.amazonaws.com:5439",
              },
            },
            secrets: {
              urlEnv,
              awsAccessKeyIdEnv: TEST_ACCESS_KEY_ID,
              awsSecretAccessKeyEnv: TEST_SECRET_ACCESS_KEY,
              awsSessionTokenEnv: TEST_SESSION_TOKEN,
            },
          },
          { clock },
        );

        const check = await connector.check();
        expect(check).toEqual({
          reachable: true,
          missingPermissions: ["authentication"],
          warnings: ["credentials_rejected"],
          error: { code: "system_denied" },
          credentialsRejected: true,
        });

        expect(capturedPasswords).toHaveLength(1);
        const sentToken = capturedPasswords[0] ?? "";
        expect(sentToken).toStartWith(
          "custom-rds.us-west-2.rds.amazonaws.com:5439/?Action=connect&DBUser=dopusk_conn",
        );
        expect(sentToken).toContain("X-Amz-Date=20261208T094626Z");
        expect(sentToken).toContain("X-Amz-Expires=900");
        expect(sentToken).toContain("X-Amz-Security-Token=");

        let caught: unknown;
        try {
          await connector.listObjects();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(ConnectorSecretRejectedError);
        const message = (caught as Error).message;
        expect(message).toContain(sqlState);
        expect(message).not.toContain(TEST_SECRET_ACCESS_KEY);
        expect(message).not.toContain(TEST_SESSION_TOKEN);
        expect(message).not.toContain(sentToken);
        expect(message).not.toContain(urlEnv);
      });
    },
  );

  test("defaults RDS IAM signing port to 5432 when endpoint omits :port over a non-5432 tunnel URL", async () => {
    await withMockPgAuthServer("28P01", async (tunnelPort, capturedPasswords) => {
      const clock = new ManualClock(new Date("2026-12-08T09:46:26.000Z"));
      const connector = createPostgresConnector(
        {
          connection: {
            roles: ["app_ro"],
            accountRoles: ["rds_iam"],
            auth: {
              provider: "aws_rds_iam",
              region: "us-east-1",
              endpoint: "prod-db.123456789012.us-east-1.rds.amazonaws.com",
            },
          },
          secrets: {
            urlEnv: `postgresql://dopusk_conn@127.0.0.1:${tunnelPort}/app`,
            awsAccessKeyIdEnv: TEST_ACCESS_KEY_ID,
            awsSecretAccessKeyEnv: TEST_SECRET_ACCESS_KEY,
          },
        },
        { clock },
      );

      await connector.check();
      expect(capturedPasswords).toHaveLength(1);
      expect(capturedPasswords[0]).toBe(
        "prod-db.123456789012.us-east-1.rds.amazonaws.com:5432/?Action=connect&DBUser=dopusk_conn&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261208%2Fus-east-1%2Frds-db%2Faws4_request&X-Amz-Date=20261208T094626Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&X-Amz-Signature=d2324756f22890173decfbb698f79726a8c0c8833a492ceb9e07c21f5e67cfa8",
      );
    });
  });

  test("signs URL host and port when endpoint is omitted", async () => {
    await withMockPgAuthServer("28P01", async (tunnelPort, capturedPasswords) => {
      const clock = new ManualClock(new Date("2026-12-08T09:46:26.000Z"));
      const connector = createPostgresConnector(
        {
          connection: {
            roles: ["app_ro"],
            accountRoles: ["rds_iam"],
            auth: {
              provider: "aws_rds_iam",
              region: "us-east-1",
            },
          },
          secrets: {
            urlEnv: `postgresql://dopusk_conn@127.0.0.1:${tunnelPort}/app`,
            awsAccessKeyIdEnv: TEST_ACCESS_KEY_ID,
            awsSecretAccessKeyEnv: TEST_SECRET_ACCESS_KEY,
          },
        },
        { clock },
      );

      await connector.check();
      expect(capturedPasswords).toHaveLength(1);
      expect(capturedPasswords[0]).toStartWith(
        `127.0.0.1:${tunnelPort}/?Action=connect&DBUser=dopusk_conn`,
      );
    });
  });

  test("fails closed when IAM credentials are missing in connector secrets", async () => {
    const connector = createPostgresConnector({
      connection: {
        roles: ["app_ro"],
        auth: { provider: "aws_rds_iam", region: "us-east-1" },
      },
      secrets: {
        urlEnv: "postgresql://dopusk_conn@127.0.0.1:5432/app",
      },
    });

    expect(await connector.check()).toEqual({
      reachable: false,
      missingPermissions: ["authentication"],
      warnings: ["credentials_rejected"],
      error: { code: "system_denied" },
      credentialsRejected: true,
    });
    await expect(connector.listObjects()).rejects.toBeInstanceOf(ConnectorSecretRejectedError);
  });

  test("reports system_unavailable when target host is unreachable", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const closedPort = address && typeof address !== "string" ? address.port : 1;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const connector = createPostgresConnector({
      connection: {
        roles: ["app_ro"],
        auth: { provider: "aws_rds_iam", region: "us-east-1" },
      },
      secrets: {
        urlEnv: `postgresql://dopusk_conn@127.0.0.1:${closedPort}/app`,
        awsAccessKeyIdEnv: TEST_ACCESS_KEY_ID,
        awsSecretAccessKeyEnv: TEST_SECRET_ACCESS_KEY,
      },
    });

    expect(await connector.check()).toEqual({
      reachable: false,
      missingPermissions: [],
      warnings: ["no_response"],
      error: { code: "system_unavailable" },
    });
    await expect(connector.listObjects()).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    } satisfies Partial<ConnectorError>);
  });
});
