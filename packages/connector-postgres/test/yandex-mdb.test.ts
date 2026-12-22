import { describe, expect, test } from "bun:test";
import { constants, generateKeyPairSync, verify } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { type ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { ManualClock } from "@dopusk/testing";
import { PRIVILEGED_ROLE_SET, PRIVILEGED_ROLES } from "../src/catalog";
import { createPostgresConnector } from "../src/index";
import {
  createPostgresConnectorSchema,
  DEFAULT_YANDEX_IAM_ENDPOINT,
  DEFAULT_YANDEX_MDB_ENDPOINT,
  DEFAULT_YANDEX_OPERATION_ENDPOINT,
  parseYandexEndpoint,
  postgresConnectionSchema,
} from "../src/schema";
import {
  buildYandexIamJwt,
  createYandexIamTokenProvider,
  createYandexMdbClient,
  extractPemPrivateKeyBlock,
  InvalidYandexMdbCredentialsError,
  parseYandexServiceAccountKey,
  YANDEX_JWT_TTL_SECONDS,
  YandexMdbUserAlreadyExistsError,
} from "../src/yandex-mdb";

const { privateKey: RSA_PRIVATE_PEM, publicKey: RSA_PUBLIC_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const { privateKey: EC_PRIVATE_PEM } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const TEST_KEY_ID = "aje11111111111111111";
const TEST_SA_ID = "aje22222222222222222";
const LOCK_DATABASE_URL = "postgresql://127.0.0.1:1/dopusk";
const TEST_CLUSTER_ID = "c9q1234567890abcdef0";

function makeSaKeyJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: TEST_KEY_ID,
    service_account_id: TEST_SA_ID,
    private_key: `PLEASE DO NOT REMOVE THIS LINE! Yandex.Cloud SA Key ID ${TEST_KEY_ID}\n${RSA_PRIVATE_PEM}`,
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function buildPgPasswordRejectFrame(sqlState: "28P01" | "28000", message: string): Buffer {
  const fields = Buffer.concat([
    Buffer.from("SERROR\0", "utf8"),
    Buffer.from("VERROR\0", "utf8"),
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

describe("parseYandexServiceAccountKey and buildYandexIamJwt", () => {
  test("signs a valid PS256 JWT verifiable with node:crypto.verify using RSA public key", () => {
    const key = parseYandexServiceAccountKey(makeSaKeyJson());
    expect(key.id).toBe(TEST_KEY_ID);
    expect(key.serviceAccountId).toBe(TEST_SA_ID);

    const now = new Date("2026-12-08T10:00:00.000Z");
    const audience = `${DEFAULT_YANDEX_IAM_ENDPOINT}/iam/v1/tokens`;
    const jwt = buildYandexIamJwt({ key, audience, now });
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [encodedHeader = "", encodedPayload = "", encodedSig = ""] = parts;

    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(header).toEqual({ typ: "JWT", alg: "PS256", kid: TEST_KEY_ID });
    const expectedIat = Math.floor(now.getTime() / 1000);
    expect(payload).toEqual({
      iss: TEST_SA_ID,
      aud: audience,
      iat: expectedIat,
      exp: expectedIat + YANDEX_JWT_TTL_SECONDS,
    });

    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const valid = verify(
      "sha256",
      Buffer.from(signingInput, "utf8"),
      {
        key: RSA_PUBLIC_PEM,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: 32,
      },
      Buffer.from(encodedSig, "base64url"),
    );
    expect(valid).toBe(true);

    const tampered = verify(
      "sha256",
      Buffer.from(`${encodedHeader}.${encodedPayload}x`, "utf8"),
      {
        key: RSA_PUBLIC_PEM,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: 32,
      },
      Buffer.from(encodedSig, "base64url"),
    );
    expect(tampered).toBe(false);
  });

  test("rejects missing, malformed, and non-RSA service account keys fail-closed", () => {
    const invalidInputs: Array<string | undefined> = [
      undefined,
      "",
      "   ",
      "not-json",
      JSON.stringify({ id: TEST_KEY_ID }),
      JSON.stringify({ id: TEST_KEY_ID, service_account_id: TEST_SA_ID, private_key: "not-a-pem" }),
      makeSaKeyJson({ private_key: EC_PRIVATE_PEM }),
    ];
    for (const input of invalidInputs) {
      expect(() => parseYandexServiceAccountKey(input)).toThrow(InvalidYandexMdbCredentialsError);
    }
  });

  test("extracts PEM blocks in linear time without backtracking and rejects mismatched headers/footers", () => {
    // Built from parts so that no private-key header is a literal in the source (secret scanning).
    const pemMarker = (edge: "BEGIN" | "END", ...labelParts: string[]) =>
      `-----${edge} ${labelParts.join(" ")}-----`;
    const pkcs8Begin = pemMarker("BEGIN", "PRIVATE", "KEY");
    const pkcs8End = pemMarker("END", "PRIVATE", "KEY");
    const pkcs1Begin = pemMarker("BEGIN", "RSA", "PRIVATE", "KEY");
    const pkcs1End = pemMarker("END", "RSA", "PRIVATE", "KEY");

    const repeatedPrefix = pkcs8Begin.repeat(5_000);
    const mismatchedPkcs8ToPkcs1 = `${repeatedPrefix}\nAAAA\n${pkcs1End}`;
    const mismatchedPkcs1ToPkcs8 = `${pkcs1Begin}\nAAAA\n${pkcs8End}`;
    const emptyBody = `${pkcs8Begin}\n   \n${pkcs8End}`;
    const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));

    const startedAt = performance.now();
    expect(extractPemPrivateKeyBlock(repeatedPrefix)).toBeUndefined();
    expect(extractPemPrivateKeyBlock(mismatchedPkcs8ToPkcs1)).toBeUndefined();
    expect(extractPemPrivateKeyBlock(mismatchedPkcs1ToPkcs8)).toBeUndefined();
    expect(extractPemPrivateKeyBlock(emptyBody)).toBeUndefined();

    expect(() =>
      parseYandexServiceAccountKey(makeSaKeyJson({ private_key: repeatedPrefix })),
    ).toThrow(InvalidYandexMdbCredentialsError);
    expect(() =>
      parseYandexServiceAccountKey(makeSaKeyJson({ private_key: mismatchedPkcs8ToPkcs1 })),
    ).toThrow(InvalidYandexMdbCredentialsError);
    expect(() =>
      parseYandexServiceAccountKey(makeSaKeyJson({ private_key: mismatchedPkcs1ToPkcs8 })),
    ).toThrow(InvalidYandexMdbCredentialsError);

    // Exercise extractKeySecrets on both JSON-wrapped private_key and raw malformed input paths.
    const jsonSecrets = createYandexIamTokenProvider({
      saKeyJson: makeSaKeyJson({ private_key: repeatedPrefix }),
      clock,
    }).scrubbedSecrets();
    expect(jsonSecrets).toContain(repeatedPrefix);

    const rawSecrets = createYandexIamTokenProvider({
      saKeyJson: repeatedPrefix,
      clock,
    }).scrubbedSecrets();
    expect(rawSecrets).toEqual([repeatedPrefix]);

    expect(performance.now() - startedAt).toBeLessThan(50);

    const pkcs1 = `${pkcs1Begin}\nMIIE\n${pkcs1End}`;
    expect(extractPemPrivateKeyBlock(`prefix\n${pkcs1}\ntrailer`)).toBe(pkcs1);
  });
});

describe("createYandexIamTokenProvider", () => {
  test("exchanges JWT, caches IAM token, deduplicates concurrent requests, and refreshes before expiry", async () => {
    const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));
    let exchangeCount = 0;
    const seenJwts: string[] = [];

    const stubFetch = async (url: string, init?: RequestInit) => {
      expect(url).toBe(`${DEFAULT_YANDEX_IAM_ENDPOINT}/iam/v1/tokens`);
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body ?? "{}")) as { jwt?: string };
      expect(typeof body.jwt).toBe("string");
      seenJwts.push(body.jwt ?? "");
      exchangeCount += 1;
      const expiresAt = new Date(clock.now().getTime() + 60 * 60_000).toISOString();
      return jsonResponse({
        iamToken: `t1.iam-token-${exchangeCount}`,
        expiresAt,
      });
    };

    const provider = createYandexIamTokenProvider({
      saKeyJson: makeSaKeyJson(),
      clock,
      fetch: stubFetch,
    });

    const [t1, t2] = await Promise.all([provider.getToken(), provider.getToken()]);
    expect(t1).toBe("t1.iam-token-1");
    expect(t2).toBe("t1.iam-token-1");
    expect(exchangeCount).toBe(1);

    clock.advanceBy(54 * 60_000 + 59_000);
    expect(await provider.getToken()).toBe("t1.iam-token-1");
    expect(exchangeCount).toBe(1);

    clock.advanceBy(1_000);
    const refreshed = await provider.getToken();
    expect(refreshed).toBe("t1.iam-token-2");
    expect(exchangeCount).toBe(2);

    provider.invalidate(refreshed);
    clock.advanceBy(1_000);
    expect(await provider.getToken()).toBe("t1.iam-token-3");
    expect(exchangeCount).toBe(3);

    const scrubbed = provider.scrubbedSecrets();
    expect(scrubbed).toContain("t1.iam-token-1");
    expect(scrubbed).toContain("t1.iam-token-2");
    expect(scrubbed).toContain("t1.iam-token-3");
    expect(scrubbed).toContain(seenJwts[0] ?? "");
    expect(scrubbed).toContain(RSA_PRIVATE_PEM.trim());
  });

  test("maps IAM exchange 401/403, 429 Retry-After, 5xx, and network errors without leaking secrets", async () => {
    const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));
    const saKeyJson = makeSaKeyJson();

    const rejectedProvider = createYandexIamTokenProvider({
      saKeyJson,
      clock,
      fetch: async () => jsonResponse({ message: `bad jwt ${RSA_PRIVATE_PEM}` }, 401),
    });
    let rejectedError: unknown;
    try {
      await rejectedProvider.getToken();
    } catch (error) {
      rejectedError = error;
    }
    expect(rejectedError).toBeInstanceOf(ConnectorSecretRejectedError);
    expect((rejectedError as Error).message).not.toContain("PRIVATE KEY");
    expect((rejectedError as Error).message).not.toContain(TEST_SA_ID);

    const rateLimitedProvider = createYandexIamTokenProvider({
      saKeyJson,
      clock,
      fetch: async () =>
        jsonResponse({ message: "too many requests" }, 429, {
          "retry-after": "15",
        }),
    });
    await expect(rateLimitedProvider.getToken()).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
      retryAfterMs: 15_000,
    } satisfies Partial<ConnectorError>);

    const failingFetchProvider = createYandexIamTokenProvider({
      saKeyJson,
      clock,
      fetch: async () => {
        throw new Error("network down");
      },
    });
    await expect(failingFetchProvider.getToken()).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    } satisfies Partial<ConnectorError>);
  });
});

describe("createYandexMdbClient", () => {
  test("paginates users, polls operations to completion, refreshes on 401, and maps errors", async () => {
    const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));
    let tokenSeq = 0;
    let pollCount = 0;
    let unauthorizedOnce = true;
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];

    const stubFetch = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
      requests.push({ method, url, body });

      if (url === `${DEFAULT_YANDEX_IAM_ENDPOINT}/iam/v1/tokens`) {
        tokenSeq += 1;
        return jsonResponse({
          iamToken: `t1.tok-${tokenSeq}`,
          expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
        });
      }

      const authHeader = new Headers(init?.headers).get("authorization");
      if (url.endsWith(`/clusters/${TEST_CLUSTER_ID}`) && method === "GET") {
        if (unauthorizedOnce) {
          unauthorizedOnce = false;
          expect(authHeader).toBe("Bearer t1.tok-1");
          return jsonResponse({ message: "expired" }, 401);
        }
        expect(authHeader).toBe("Bearer t1.tok-2");
        return jsonResponse({ id: TEST_CLUSTER_ID, name: "prod", status: "RUNNING" });
      }

      if (
        url.startsWith(
          `${DEFAULT_YANDEX_MDB_ENDPOINT}/managed-postgresql/v1/clusters/${TEST_CLUSTER_ID}/users?`,
        )
      ) {
        const parsed = new URL(url);
        if (!parsed.searchParams.get("pageToken")) {
          return jsonResponse({
            users: [
              { name: "alice", login: true, grants: ["app_ro"], authMethod: "AUTH_METHOD_IAM" },
            ],
            nextPageToken: "page-2",
          });
        }
        expect(parsed.searchParams.get("pageToken")).toBe("page-2");
        return jsonResponse({
          users: [{ name: "bob", login: false, grants: [], authMethod: "AUTH_METHOD_IAM" }],
        });
      }

      if (url.endsWith(`/clusters/${TEST_CLUSTER_ID}/users/missing`) && method === "GET") {
        return jsonResponse({ message: "not found" }, 404);
      }

      if (url.endsWith(`/clusters/${TEST_CLUSTER_ID}/users`) && method === "POST") {
        return jsonResponse({ id: "op-create-1", done: false });
      }

      if (url.endsWith(`/clusters/${TEST_CLUSTER_ID}/users/alice`) && method === "PATCH") {
        return jsonResponse({ id: "op-patch-1", done: true });
      }

      if (url === `${DEFAULT_YANDEX_OPERATION_ENDPOINT}/operations/op-create-1`) {
        pollCount += 1;
        return jsonResponse({ id: "op-create-1", done: pollCount >= 2 });
      }

      return jsonResponse({ message: `unexpected ${method} ${url}` }, 500);
    };

    const client = createYandexMdbClient({
      clusterId: TEST_CLUSTER_ID,
      connLimit: 10,
      saKeyJson: makeSaKeyJson(),
      clock,
      fetch: stubFetch,
      pollIntervalMs: 10,
      sleep: async (ms) => {
        clock.advanceBy(ms);
      },
    });

    expect(await client.getCluster()).toMatchObject({ id: TEST_CLUSTER_ID, status: "RUNNING" });
    expect(tokenSeq).toBe(2);

    const users = await client.listUsers();
    expect(users.map((u) => u.name)).toEqual(["alice", "bob"]);
    expect(await client.getUser("missing")).toBeNull();

    await client.createUser({
      name: "carol",
      login: false,
      grants: ["auth_role"],
      permissions: [{ databaseName: "app" }],
      authMethod: "AUTH_METHOD_IAM",
    });
    expect(pollCount).toBe(2);
    const createReq = requests.find((r) => r.method === "POST" && r.url.endsWith("/users"));
    expect(createReq?.body).toEqual({
      userSpec: {
        name: "carol",
        login: false,
        connLimit: "10",
        authMethod: "AUTH_METHOD_IAM",
        grants: ["auth_role"],
        permissions: [{ databaseName: "app" }],
      },
    });

    await client.updateUser("alice", { login: false, grants: ["app_ro", "reports_ro"] });
    const patchReq = requests.find((r) => r.method === "PATCH" && r.url.endsWith("/users/alice"));
    expect(patchReq?.body).toEqual({
      updateMask: "login,grants",
      login: false,
      grants: ["app_ro", "reports_ro"],
    });
  });

  test.each(["user creation", "password write"])(
    "default polling waits out a %s that takes 95 seconds",
    async (kind) => {
      const clock = new ManualClock("2026-01-01T00:00:00Z");
      const startedAtMs = clock.now().getTime();
      const client = createYandexMdbClient({
        clusterId: TEST_CLUSTER_ID,
        connLimit: 10,
        clock,
        tokenProvider: {
          getToken: async () => "test-token",
          invalidate() {},
          scrubbedSecrets: () => [],
        },
        fetch: async () =>
          jsonResponse({
            id: "slow-operation",
            done: clock.now().getTime() - startedAtMs >= 95_000,
          }),
        sleep: async (ms) => {
          clock.advanceBy(ms);
        },
      });
      const write =
        kind === "user creation"
          ? client.createUser({ name: "dopusk_jane", login: false })
          : client.updateUser(
              "dopusk_jane",
              { password: "test-only-password" },
              { idempotencyKey: "write-1" },
            );
      await expect(write).resolves.toBeUndefined();
    },
  );

  test.each(["a new request", "a recorded operation"])(
    "polling %s rejects a later answer for another operation",
    async (entry) => {
      let reads = 0;
      const terminal: string[] = [];
      const client = createYandexMdbClient({
        clusterId: TEST_CLUSTER_ID,
        connLimit: 10,
        clock: new ManualClock("2026-01-01T00:00:00Z"),
        tokenProvider: {
          getToken: async () => "test-token",
          invalidate() {},
          scrubbedSecrets: () => [],
        },
        fetch: async (_url, init) => {
          if (init?.method === "POST") return jsonResponse({ id: "op-1", done: false });
          reads += 1;
          return jsonResponse(
            reads === 1 ? { id: "op-1", done: false } : { id: "op-2", done: true },
          );
        },
        sleep: async () => {},
      });
      const onTerminal = async ({ id }: { id: string }) => {
        terminal.push(id);
      };
      const creation =
        entry === "a new request"
          ? client.createUser({ name: "dopusk_jane", login: false }, { onTerminal })
          : client.waitCreateUserOperation("op-1", { onTerminal });
      await expect(creation).rejects.toMatchObject({
        kind: "retryable",
        reason: "system_unavailable",
      });
      expect(reads).toBe(2);
      expect(terminal).toEqual([]);
    },
  );

  test("maps HTTP 403, 404, 409, 429, 5xx, operation error codes, and polling timeouts", async () => {
    const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));
    let mode:
      | "forbidden"
      | "not_found"
      | "conflict"
      | "rate_limit"
      | "server_error"
      | "op_denied"
      | "op_unauth"
      | "op_unavailable"
      | "op_timeout" = "forbidden";

    const stubFetch = async (url: string) => {
      if (url.endsWith("/iam/v1/tokens")) {
        return jsonResponse({
          iamToken: "t1.static-tok",
          expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
        });
      }
      if (url.includes("/operations/")) {
        if (mode === "op_denied") {
          return jsonResponse({ id: "op-1", done: true, error: { code: 7, message: "denied" } });
        }
        if (mode === "op_unauth") {
          return jsonResponse({ id: "op-1", done: true, error: { code: 16, message: "unauth" } });
        }
        if (mode === "op_unavailable") {
          return jsonResponse({ id: "op-1", done: true, error: { code: 14, message: "busy" } });
        }
        return jsonResponse({ id: "op-1", done: false });
      }
      if (mode === "forbidden") return jsonResponse({ message: "forbidden" }, 403);
      if (mode === "not_found") return jsonResponse({ message: "not found" }, 404);
      if (mode === "conflict") return jsonResponse({ message: "exists" }, 409);
      if (mode === "rate_limit") {
        return jsonResponse({ message: "slow down" }, 429, { "retry-after": "5" });
      }
      if (mode === "server_error") return jsonResponse({ message: "oops" }, 503);
      return jsonResponse({ id: "op-1", done: false });
    };

    const client = createYandexMdbClient({
      clusterId: TEST_CLUSTER_ID,
      connLimit: 10,
      saKeyJson: makeSaKeyJson(),
      clock,
      fetch: stubFetch,
      pollIntervalMs: 100,
      maxPollAttempts: 2,
      sleep: async (ms) => {
        clock.advanceBy(ms);
      },
    });

    mode = "forbidden";
    await expect(client.getCluster()).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });

    mode = "not_found";
    await expect(client.updateUser("alice", { login: false })).rejects.toMatchObject({
      kind: "permanent",
      reason: "account_missing",
    });
    await expect(client.getCluster()).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_unavailable",
    });

    mode = "conflict";
    await expect(client.createUser({ name: "alice", login: true })).rejects.toBeInstanceOf(
      YandexMdbUserAlreadyExistsError,
    );
    await expect(client.updateUser("alice", { login: false })).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    await expect(client.updateUser("alice", { grants: ["app_ro"] })).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });

    mode = "rate_limit";
    await expect(client.listUsers()).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
      retryAfterMs: 5_000,
    });

    mode = "server_error";
    await expect(client.listUsers()).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });

    mode = "op_denied";
    await expect(client.updateUser("alice", { login: false })).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });

    mode = "op_unauth";
    await expect(client.updateUser("alice", { login: false })).rejects.toBeInstanceOf(
      ConnectorSecretRejectedError,
    );

    mode = "op_unavailable";
    await expect(client.updateUser("alice", { login: false })).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });

    mode = "op_timeout";
    await expect(client.updateUser("alice", { login: false })).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
  });

  test("sends connLimit as a decimal string and reports only known connection budget failures of user creation", async () => {
    const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));
    const sumMessage = "max_connections is less than sum of users connection limit";
    const tooHighMessage = "max_connections conn_limit is too high";
    const rangeMessage = "conn_limit must be greater than or equal to 10";
    const budget = { kind: "permanent", reason: "yandex_mdb_connection_budget_exceeded" };
    const denied = { kind: "permanent", reason: "system_denied" };
    const unavailable = { kind: "retryable", reason: "system_unavailable" };
    const pending = () => jsonResponse({ id: "op-1", done: false });
    const succeeded = () => jsonResponse({ id: "op-1", done: true });
    const failed = (code: number, message: string) =>
      jsonResponse({ id: "op-1", done: true, error: { code, message } });
    const rejected = (status: number, message: string) =>
      jsonResponse({ code: status, message }, status);

    const cases = [
      {
        name: "POST about the sum of user limits",
        post: rejected(400, sumMessage),
        operation: succeeded(),
        expected: budget,
      },
      {
        name: "POST about a too high conn_limit",
        post: rejected(400, tooHighMessage),
        operation: succeeded(),
        expected: budget,
      },
      {
        name: "finished operation about the sum of user limits",
        post: pending(),
        operation: failed(8, sumMessage),
        expected: budget,
      },
      {
        name: "finished operation with an invalid-argument code",
        post: pending(),
        operation: failed(3, tooHighMessage),
        expected: budget,
      },
      {
        name: "POST about a field range",
        post: rejected(400, rangeMessage),
        operation: succeeded(),
        expected: denied,
      },
      {
        name: "POST 403 with a budget message",
        post: rejected(403, sumMessage),
        operation: succeeded(),
        expected: denied,
      },
      {
        name: "POST 409 with a budget message",
        post: rejected(409, sumMessage),
        operation: succeeded(),
        expected: YandexMdbUserAlreadyExistsError,
      },
      {
        name: "POST 429 with a budget message",
        post: rejected(429, sumMessage),
        operation: succeeded(),
        expected: unavailable,
      },
      {
        name: "POST 503 with a budget message",
        post: rejected(503, sumMessage),
        operation: succeeded(),
        expected: unavailable,
      },
      {
        name: "finished operation about a field range",
        post: pending(),
        operation: failed(8, rangeMessage),
        expected: unavailable,
      },
      {
        name: "finished invalid-argument operation about a field range",
        post: pending(),
        operation: failed(3, rangeMessage),
        expected: denied,
      },
      { name: "no failure", post: pending(), operation: succeeded(), expected: null },
    ];

    for (const { name, post, operation, expected } of cases) {
      let body: unknown;
      const client = createYandexMdbClient({
        clusterId: TEST_CLUSTER_ID,
        connLimit: 25,
        saKeyJson: makeSaKeyJson(),
        clock,
        pollIntervalMs: 1,
        sleep: async () => {},
        fetch: async (url, init) => {
          if (url.endsWith("/iam/v1/tokens")) {
            return jsonResponse({
              iamToken: "t1.static-tok",
              expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
            });
          }
          if (url.endsWith("/users") && init?.method === "POST") {
            body = JSON.parse(String(init.body));
            return post;
          }
          if (url.includes("/operations/")) return operation;
          throw new Error(`Unexpected request ${init?.method} ${url}`);
        },
      });

      let caught: unknown;
      try {
        await client.createUser({ name: "carol", login: true });
      } catch (error) {
        caught = error;
      }
      if (expected === null) {
        expect(caught, name).toBeUndefined();
      } else if (expected === YandexMdbUserAlreadyExistsError) {
        expect(caught, name).toBeInstanceOf(YandexMdbUserAlreadyExistsError);
      } else {
        expect(caught, name).toMatchObject(expected);
      }
      expect(body, name).toEqual({
        userSpec: { name: "carol", login: true, connLimit: "25", authMethod: "AUTH_METHOD_IAM" },
      });
      const technical = caught instanceof Error ? caught.message : "";
      for (const message of [sumMessage, tooHighMessage, rangeMessage]) {
        expect(technical, name).not.toContain(message);
      }
    }

    let patchBody: unknown;
    const otherOperation = createYandexMdbClient({
      clusterId: TEST_CLUSTER_ID,
      connLimit: 25,
      saKeyJson: makeSaKeyJson(),
      clock,
      pollIntervalMs: 1,
      sleep: async () => {},
      fetch: async (url, init) => {
        if (url.endsWith("/iam/v1/tokens")) {
          return jsonResponse({
            iamToken: "t1.static-tok",
            expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
          });
        }
        if (init?.method === "PATCH") {
          patchBody = JSON.parse(String(init.body));
          return jsonResponse({ id: "op-1", done: false });
        }
        return failed(8, sumMessage);
      },
    });
    await expect(otherOperation.updateUser("carol", { login: false })).rejects.toMatchObject(
      unavailable,
    );
    expect(patchBody).toEqual({ updateMask: "login", login: false });
  });
});

describe("yandex_mdb schema validation and SSRF protection", () => {
  test("validates yandex_mdb auth fields, capabilities, secretKeys, and rejects unsafe endpoints", () => {
    const personalConnection = {
      accounts: "personal",
      roles: ["app_ro"],
      auth: {
        provider: "yandex_mdb",
        clusterId: TEST_CLUSTER_ID,
      },
    };
    expect(postgresConnectionSchema.safeParse(personalConnection).success).toBe(true);
    const personalSchema = createPostgresConnectorSchema(personalConnection);
    expect(personalSchema.secretKeys).toEqual(["urlEnv", "yandexSaKeyJsonEnv"]);
    expect(personalSchema.optionalSecretKeys).toBeUndefined();
    expect(personalSchema.capabilities).toEqual([
      "ensureAccount",
      "disableAccount",
      "enableAccount",
    ]);

    const jitSchema = createPostgresConnectorSchema({ ...personalConnection, accounts: "jit" });
    expect(jitSchema.capabilities).toEqual(["ensureAccount", "disableAccount"]);

    const customEndpoints = {
      roles: ["app_ro"],
      auth: {
        provider: "yandex_mdb",
        clusterId: TEST_CLUSTER_ID,
        iamEndpoint: "https://iam.api.yandexcloud.kz/",
        mdbEndpoint: "https://mdb.api.yandexcloud.kz:8443",
        organizationEndpoint: "https://organization-manager.api.yandexcloud.kz",
        operationEndpoint: "https://operation.api.yandexcloud.kz",
      },
    };
    expect(postgresConnectionSchema.safeParse(customEndpoints).success).toBe(true);
    expect(parseYandexEndpoint("https://mdb.api.cloud.yandex.net/")).toBe(
      "https://mdb.api.cloud.yandex.net",
    );

    const metadataIpv4 = [169, 254, 169, 254].join(".");
    const cgnatMetadataIpv4 = [100, 100, 100, 200].join(".");
    const metadataHost = ["metadata", "google", "internal"].join(".");
    const unsafeEndpoints = [
      "http://mdb.api.cloud.yandex.net",
      "https://user:pass@example.com",
      "https://mdb.api.cloud.yandex.net/extra/path",
      "https://mdb.api.cloud.yandex.net/?q=1",
      "https://mdb.api.cloud.yandex.net/#frag",
      "https://localhost",
      "https://api.localhost",
      "https://127.0.0.1",
      `https://${metadataIpv4}`,
      `https://${cgnatMetadataIpv4}`,
      "https://0.0.0.0",
      "https://[::]",
      "https://[::1]",
      "https://[0:0:0:0:0:0:0:1]",
      "https://[fd00:ec2::254]",
      "https://[fd00:0ec2:0:0:0:0:0:0254]",
      "https://[::ffff:127.0.0.1]",
      `https://[::ffff:${metadataIpv4}]`,
      `https://[::ffff:${cgnatMetadataIpv4}]`,
      "https://[::127.0.0.1]",
      `https://[::${metadataIpv4}]`,
      `https://[::${cgnatMetadataIpv4}]`,
      "https://[::ffff:0:127.0.0.1]",
      `https://[::ffff:0:${metadataIpv4}]`,
      `https://[::ffff:0:${cgnatMetadataIpv4}]`,
      "https://[64:ff9b::127.0.0.1]",
      `https://[64:ff9b::${metadataIpv4}]`,
      `https://[64:ff9b::${cgnatMetadataIpv4}]`,
      `https://[64:ff9b:1::${metadataIpv4}]`,
      "https://[fe80::1]",
      "https://[febf::1]",
      `https://${metadataHost}`,
    ];
    for (const bad of unsafeEndpoints) {
      expect(parseYandexEndpoint(bad)).toBeNull();
      for (const key of ["mdbEndpoint", "organizationEndpoint"]) {
        expect(
          postgresConnectionSchema.safeParse({
            roles: ["app_ro"],
            auth: { provider: "yandex_mdb", clusterId: TEST_CLUSTER_ID, [key]: bad },
          }).success,
          `${key} ${bad}`,
        ).toBe(false);
      }
    }

    expect(parseYandexEndpoint("https://[2001:db8::1]")).toBe("https://[2001:db8::1]");
    expect(parseYandexEndpoint("https://203.0.113.10")).toBe("https://203.0.113.10");
    expect(parseYandexEndpoint("https://[64:ff9b::203.0.113.10]")).toBe(
      "https://[64:ff9b::cb00:710a]",
    );

    expect(PRIVILEGED_ROLES).toContain("mdb_write_all_data");
    expect(PRIVILEGED_ROLES).toContain("mdb_replication");
    expect(PRIVILEGED_ROLE_SET.has("mdb_write_all_data")).toBe(true);
    expect(PRIVILEGED_ROLE_SET.has("mdb_replication")).toBe(true);

    const invalidAuths = [
      { roles: ["app_ro"], auth: { provider: "yandex_mdb" } },
      { roles: ["app_ro"], auth: { provider: "yandex_mdb", clusterId: "../other" } },
      {
        roles: ["app_ro"],
        auth: { provider: "yandex_mdb", clusterId: TEST_CLUSTER_ID, extra: true },
      },
    ];
    for (const invalid of invalidAuths) {
      expect(postgresConnectionSchema.safeParse(invalid).success).toBe(false);
    }
  });

  test("defaults connLimit to 10 and rejects zero, negative, fractional, and out-of-variant values", () => {
    const yandexAuth = { provider: "yandex_mdb", clusterId: TEST_CLUSTER_ID };
    const parse = (connection: Record<string, unknown>) =>
      postgresConnectionSchema.safeParse({ roles: ["app_ro"], ...connection });

    expect(parse({ auth: yandexAuth })).toMatchObject({
      success: true,
      data: { auth: { connLimit: 10 } },
    });
    expect(parse({ auth: { ...yandexAuth, connLimit: 25 } })).toMatchObject({
      success: true,
      data: { auth: { connLimit: 25 } },
    });
    expect(parse({ auth: { ...yandexAuth, connLimit: 1 } }).success).toBe(true);

    for (const connLimit of [0, -1, 1.5, "10", null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(parse({ auth: { ...yandexAuth, connLimit } }).success).toBe(false);
    }
    expect(parse({ connLimit: 10 }).success).toBe(false);
    expect(
      parse({ auth: { provider: "aws_rds_iam", region: "us-east-1", connLimit: 10 } }).success,
    ).toBe(false);
  });
});

test("a Yandex MDB connector requires the dopusk database URL at construction", () => {
  expect(() => {
    createPostgresConnector({
      connection: {
        roles: ["app_ro"],
        auth: { provider: "yandex_mdb", clusterId: TEST_CLUSTER_ID },
      },
      secrets: {
        urlEnv: "postgresql://dopusk_conn:pass@127.0.0.1:5432/app",
        yandexSaKeyJsonEnv: makeSaKeyJson(),
      },
    });
  }).toThrow("Yandex Managed PostgreSQL requires the dopusk database URL for account locks");
});

describe("PostgreSQL Yandex MDB IAM password wire auth and secret scrubbing", () => {
  test("sends IAM token as SQL password when urlEnv omits password and scrubs all secrets on 28P01", async () => {
    await withMockPgAuthServer("28P01", async (port, capturedPasswords) => {
      const clock = new ManualClock(new Date("2026-12-08T10:00:00.000Z"));
      const iamToken = "t1.super-secret-yandex-iam-token-value";
      const saKeyJson = makeSaKeyJson();
      const urlEnv = `postgresql://dopusk_conn@127.0.0.1:${port}/app`;

      const connector = createPostgresConnector(
        {
          connection: {
            roles: ["app_ro"],
            auth: { provider: "yandex_mdb", clusterId: TEST_CLUSTER_ID },
          },
          secrets: {
            urlEnv,
            yandexSaKeyJsonEnv: saKeyJson,
          },
        },
        {
          clock,
          yandexMdbLockUrl: LOCK_DATABASE_URL,
          fetch: async (url: string) => {
            if (url.endsWith("/iam/v1/tokens")) {
              return jsonResponse({
                iamToken,
                expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
              });
            }
            return jsonResponse({}, 500);
          },
        },
      );

      expect(await connector.check()).toEqual({
        reachable: true,
        missingPermissions: ["authentication"],
        warnings: ["credentials_rejected"],
        error: { code: "system_denied" },
        credentialsRejected: true,
      });
      expect(capturedPasswords).toEqual([iamToken]);

      let caught: unknown;
      try {
        await connector.listObjects();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConnectorSecretRejectedError);
      const message = (caught as Error).message;
      expect(message).toContain("28P01");
      expect(message).not.toContain(iamToken);
      expect(message).not.toContain(saKeyJson);
      expect(message).not.toContain(RSA_PRIVATE_PEM.trim());
      expect(message).not.toContain(urlEnv);
    });
  });

  test("check() fails closed with reachable=false when yandexSaKeyJsonEnv is missing or invalid", async () => {
    const connector = createPostgresConnector(
      {
        connection: {
          roles: ["app_ro"],
          auth: { provider: "yandex_mdb", clusterId: TEST_CLUSTER_ID },
        },
        secrets: {
          urlEnv: "postgresql://dopusk_conn:pass@127.0.0.1:5432/app",
          yandexSaKeyJsonEnv: "{not-valid-json",
        },
      },
      { yandexMdbLockUrl: LOCK_DATABASE_URL },
    );

    expect(await connector.check()).toEqual({
      reachable: false,
      missingPermissions: ["authentication"],
      warnings: ["credentials_rejected"],
      error: { code: "system_denied" },
      credentialsRejected: true,
    });
  });
});
