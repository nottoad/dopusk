import { expect, test } from "bun:test";
import { ManualClock } from "@dopusk/testing";
import { createYandexMdbClient } from "../src/yandex-mdb";

test("password writes send only password, SCRAM and optional sign-in with their idempotency key", async () => {
  const requests: { body: unknown; key: string | null }[] = [];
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
      requests.push({
        body: JSON.parse(String(init?.body)),
        key: new Headers(init?.headers).get("Idempotency-Key"),
      });
      return Response.json({ id: "write-operation", done: true });
    },
  });
  await client.updateUser(
    "dopusk_jane",
    { password: "test-only-password" },
    { idempotencyKey: "write-1" },
  );
  await client.updateUser(
    "dopusk_jane",
    { password: "test-only-password", login: false },
    { idempotencyKey: "write-2" },
  );
  expect(requests).toEqual([
    {
      key: "write-1",
      body: {
        password: "test-only-password",
        userPasswordEncryption: "USER_PASSWORD_ENCRYPTION_SCRAM_SHA_256",
        updateMask: "password,userPasswordEncryption",
      },
    },
    {
      key: "write-2",
      body: {
        password: "test-only-password",
        userPasswordEncryption: "USER_PASSWORD_ENCRYPTION_SCRAM_SHA_256",
        login: false,
        updateMask: "password,userPasswordEncryption,login",
      },
    },
  ]);
});

test("an unresolved password operation stops at either polling limit without marking it terminal", async () => {
  for (const limit of ["attempts", "time"] as const) {
    const clock = new ManualClock("2026-01-01T00:00:00Z");
    let polls = 0;
    let started = 0;
    let finished = 0;
    const client = createYandexMdbClient({
      clusterId: "cluster1",
      connLimit: 10,
      clock,
      maxPollAttempts: limit === "attempts" ? 2 : 20,
      operationTimeoutMs: limit === "time" ? 5 : 100,
      pollIntervalMs: limit === "time" ? 3 : 1,
      sleep: async (ms) => {
        clock.advanceBy(ms);
      },
      tokenProvider: {
        getToken: async () => "test-token",
        invalidate() {},
        scrubbedSecrets: () => [],
      },
      fetch: async (_url, init) => {
        if (init?.method === "GET") polls += 1;
        return Response.json({ id: "write-operation", done: false });
      },
    });
    await expect(
      client.updateUser(
        "dopusk_jane",
        { password: "test-only-password" },
        {
          idempotencyKey: "write-1",
          onOperation: async () => {
            started += 1;
          },
          onTerminal: async () => {
            finished += 1;
          },
        },
      ),
    ).rejects.toMatchObject({ kind: "retryable" });
    expect(started).toBe(1);
    expect(finished).toBe(0);
    expect(polls).toBe(limit === "attempts" ? 2 : 1);
  }
});

test("a password write refused during another operation is retryable without exposing its password", async () => {
  const password = "test-only-password";
  const client = createYandexMdbClient({
    clusterId: "cluster1",
    connLimit: 10,
    clock: new ManualClock("2026-01-01T00:00:00Z"),
    tokenProvider: {
      getToken: async () => "test-token",
      invalidate() {},
      scrubbedSecrets: () => [],
    },
    fetch: async () => Response.json({ message: password }, { status: 409 }),
  });
  const error = await client
    .updateUser("dopusk_jane", { password }, { idempotencyKey: "write-1" })
    .then(
      () => null,
      (caught: unknown) => caught,
    );
  expect(error).toMatchObject({ kind: "retryable", reason: "system_unavailable" });
  expect(error instanceof Error && error.message.includes(password)).toBe(false);
});

test("an operation response cannot persist an echoed password as its ID", async () => {
  const password = "test-only-password";
  let recorded = false;
  const client = createYandexMdbClient({
    clusterId: "cluster1",
    connLimit: 10,
    clock: new ManualClock("2026-01-01T00:00:00Z"),
    tokenProvider: {
      getToken: async () => "test-token",
      invalidate() {},
      scrubbedSecrets: () => [],
    },
    fetch: async () => Response.json({ id: password, done: true }),
  });
  const error = await client
    .updateUser(
      "dopusk_jane",
      { password },
      {
        idempotencyKey: "write-1",
        onOperation: async () => {
          recorded = true;
        },
      },
    )
    .then(
      () => null,
      (caught: unknown) => caught,
    );
  expect(error).toMatchObject({ kind: "retryable" });
  expect(error instanceof Error && error.message.includes(password)).toBe(false);
  expect(recorded).toBe(false);
});
