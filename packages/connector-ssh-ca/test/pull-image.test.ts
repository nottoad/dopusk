import { expect, test } from "bun:test";
import { type ImagePuller, pullImage } from "../testing";

// Shaped like the errors docker-modem raises for a failed registry call.
function dockerError(statusCode: number, reason: string, cause: string): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode}) ${reason} - ${cause} `), {
    statusCode,
    reason,
  });
}

const throttled = () =>
  dockerError(
    500,
    "server error",
    "error from registry: retry-after: 271.558µs, allowed: 44000/minute",
  );

function scriptedPuller(outcomes: Array<Error | "ok">) {
  const calls: number[] = [];
  const puller: ImagePuller = {
    async pull() {
      calls.push(performance.now());
      const outcome = outcomes[Math.min(calls.length, outcomes.length) - 1];
      if (outcome instanceof Error) {
        throw outcome;
      }
    },
  };
  return { puller, calls };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("an image pull that succeeds first time is attempted once", async () => {
  const { puller, calls } = scriptedPuller(["ok"]);

  await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 20 });

  expect(calls).toHaveLength(1);
});

test("a registry that throttles once is retried after one pause", async () => {
  const { puller, calls } = scriptedPuller([throttled(), "ok"]);

  await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 40 });

  expect(calls).toHaveLength(2);
  expect((calls[1] ?? 0) - (calls[0] ?? 0)).toBeGreaterThanOrEqual(35);
});

test("repeated rate limiting is retried until the pull succeeds within the budget", async () => {
  const { puller, calls } = scriptedPuller([
    dockerError(429, "unexpected", "toomanyrequests: You have reached your pull rate limit"),
    dockerError(500, "server error", "toomanyrequests: slow down"),
    dockerError(503, "server error", "service unavailable"),
    "ok",
  ]);

  await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 5 });

  expect(calls).toHaveLength(4);
});

test.each([
  ["manifest unknown", dockerError(404, "no such container", "manifest unknown: manifest unknown")],
  [
    "not found",
    dockerError(404, "no such container", "pull access denied, repository does not exist"),
  ],
  ["unauthorized", dockerError(401, "unauthorized", "unauthorized: authentication required")],
  ["forbidden", dockerError(403, "forbidden", "forbidden: access to the resource is forbidden")],
  ["denied behind a 500", dockerError(500, "server error", "denied: requested access is denied")],
  ["unknown manifest behind a 500", dockerError(500, "server error", "manifest unknown")],
])("a permanent refusal (%s) fails at once with its reason", async (_name, refusal) => {
  const { puller, calls } = scriptedPuller([refusal, "ok"]);

  const failure = await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 5 }).catch(
    (error: unknown) => error,
  );

  expect(calls).toHaveLength(1);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("OpenSSH fixture did not start");
  expect((failure as Error).message).toContain(refusal.message.trim());
  expect((failure as Error).cause).toBe(refusal);
});

test("an exhausted budget reports the last failure and stops retrying", async () => {
  const { puller, calls } = scriptedPuller([throttled()]);

  const failure = await pullImage(puller, { timeoutMs: 120, retryPauseMs: 10 }).catch(
    (error: unknown) => error,
  );

  expect((failure as Error).message).toMatch(
    /did not finish within 120 ms; last failure: .*retry-after/,
  );
  const attempts = calls.length;
  expect(attempts).toBeGreaterThan(2);
  await wait(60);
  expect(calls).toHaveLength(attempts);
});

test("a pause longer than the budget does not outlive it", async () => {
  const { puller, calls } = scriptedPuller([throttled()]);
  const started = performance.now();

  const failure = await pullImage(puller, { timeoutMs: 50, retryPauseMs: 600 }).catch(
    (error: unknown) => error,
  );

  expect(performance.now() - started).toBeLessThan(300);
  expect((failure as Error).message).toMatch(/did not finish within 50 ms; last failure: /);
  expect(calls).toHaveLength(1);
});

test("a pull that never settles fails with the budget message and no failure reason", async () => {
  const puller: ImagePuller = { pull: () => new Promise(() => {}) };

  const failure = await pullImage(puller, { timeoutMs: 50, retryPauseMs: 10 }).catch(
    (error: unknown) => error,
  );

  expect((failure as Error).message).toMatch(/did not finish within 50 ms$/);
});
