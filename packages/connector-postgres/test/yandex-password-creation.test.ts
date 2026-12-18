import { expect, test } from "bun:test";
import { ManualClock } from "@dopusk/testing";
import { yandexMdbPasswordUserName } from "../src/schema";
import { createYandexMdbClient } from "../src/yandex-mdb";

test("password account names follow the login and fail closed before a cluster call", () => {
  expect(yandexMdbPasswordUserName("Jane.DOE@example.test")).toBe("dopusk_jane.doe@example.test");
  expect(yandexMdbPasswordUserName("A".repeat(56))).toBe(`dopusk_${"a".repeat(56)}`);
  for (const login of ["", "a".repeat(57), "a/b", "a b", "á"]) {
    expect(yandexMdbPasswordUserName(login)).toBeNull();
  }
});

test("password user creation sends its key, SCRAM and disabled sign-in", async () => {
  let observed: { body: unknown; key: string | null } | undefined;
  const client = createYandexMdbClient({
    clusterId: "cluster1",
    connLimit: 10,
    clock: new ManualClock("2026-01-01T00:00:00Z"),
    tokenProvider: {
      getToken: async () => "test-token",
      invalidate() {},
      scrubbedSecrets: () => [],
    },
    fetch: async (_url, init) => {
      observed = {
        body: JSON.parse(String(init?.body)),
        key: new Headers(init?.headers).get("Idempotency-Key"),
      };
      return Response.json({ id: "operation1", done: true });
    },
  });
  await client.createUser({
    name: "dopusk_jane",
    login: false,
    authMethod: "AUTH_METHOD_PASSWORD",
    password: "test-only-password",
    idempotencyKey: "create-attempt-1",
    grants: ["auth_role"],
    permissions: [{ databaseName: "app" }],
  });
  expect(observed).toEqual({
    key: "create-attempt-1",
    body: {
      userSpec: {
        name: "dopusk_jane",
        login: false,
        connLimit: "10",
        authMethod: "AUTH_METHOD_PASSWORD",
        password: "test-only-password",
        userPasswordEncryption: "USER_PASSWORD_ENCRYPTION_SCRAM_SHA_256",
        grants: ["auth_role"],
        permissions: [{ databaseName: "app" }],
      },
    },
  });
});
